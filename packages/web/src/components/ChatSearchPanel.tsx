// Search across chat history. Shared by the chat page and the admin session
// viewer: same debounce, same result list, same jump behaviour — only the
// scope differs (all of the user's sessions vs. one conversation chain).

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Search, User, X } from "lucide-react";
import { useT } from "../hooks/useT";
import { tianshuWs } from "../lib/ws";

type SearchHit = {
  id: string;
  sessionId: string;
  role: string;
  snippet: string;
  createdAt: number;
};

export default function ChatSearchPanel({
  onClose,
  onJumpTo,
  sessionId,
}: {
  onClose: () => void;
  onJumpTo: (msgId: string) => void;
  /**
   * Scope the search to one conversation chain.
   *
   * The admin viewer opens a single user's transcript; "search" there means
   * that conversation and the compacted sessions it descends from, not every
   * session in the database.
   */
  sessionId?: string;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Subscribe to search_result WS events
  useEffect(() => {
    return tianshuWs.on("search_result", (m) => {
      setHits(m.hits);
      setSearching(false);
      setSearched(true);
    });
  }, []);

  // Debounced search
  const doSearch = useCallback((q: string) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const trimmed = q.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      setSearched(false);
      return;
    }
    setSearching(true);
    debounceRef.current = setTimeout(() => {
      tianshuWs.send({
        type: "search",
        query: trimmed,
        limit: 30,
        ...(sessionId ? { sessionId } : {}),
      });
    }, 300);
  }, [sessionId]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value);
    doSearch(e.target.value);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") onClose();
  };

  const fmtSearchTime = (ts: number): string => {
    const d = new Date(ts);
    const now = new Date();
    const h = d.getHours().toString().padStart(2, "0");
    const m = d.getMinutes().toString().padStart(2, "0");
    const time = `${h}:${m}`;
    if (d.toDateString() === now.toDateString()) return time;
    const mo = (d.getMonth() + 1).toString().padStart(2, "0");
    const dd = d.getDate().toString().padStart(2, "0");
    if (d.getFullYear() === now.getFullYear()) return `${mo}-${dd} ${time}`;
    return `${d.getFullYear()}-${mo}-${dd} ${time}`;
  };

  return (
    // shrink-0: inside a flex column whose other child is flex-1, this panel
    // would otherwise collapse to zero height and appear not to have opened.
    <div className="shrink-0 border-b border-border-subtle bg-bg-elevated/80 backdrop-blur-sm">
      {/* Search input */}
      <div className="flex items-center gap-2 px-4 py-2">
        <Search size={15} className="text-fg-fainter flex-shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          placeholder={t("chat.searchPlaceholder")}
          className="flex-1 bg-transparent text-sm text-fg-default placeholder:text-fg-fainter outline-none"
        />
        {searching && <Loader2 size={14} className="animate-spin text-fg-fainter flex-shrink-0" />}
        {query && (
          <button
            onClick={() => { setQuery(""); setHits([]); setSearched(false); }}
            className="text-fg-fainter hover:text-fg-muted flex-shrink-0"
          >
            <X size={14} />
          </button>
        )}
        <button
          onClick={onClose}
          className="text-xs text-fg-faint hover:text-fg-muted flex-shrink-0 ml-1"
        >
          {t("chat.dismiss")}
        </button>
      </div>

      {/* Results */}
      {searched && (
        <div className="max-h-64 overflow-y-auto border-t border-border-subtle/50">
          {hits.length === 0 ? (
            <div className="py-6 text-center text-xs text-fg-fainter">
              {t("chat.noSearchResults")}
            </div>
          ) : (
            <div className="py-1">
              {hits.map((hit) => (
                <button
                  key={hit.id}
                  type="button"
                  onClick={() => onJumpTo(hit.id)}
                  className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-bg-hover transition-colors"
                >
                  <div className="mt-0.5 flex-shrink-0">
                    {hit.role === "user" ? (
                      <User size={12} className="text-fg-fainter" />
                    ) : (
                      <img src="/classical/tianshu-avatar.png" alt="" className="h-3.5 w-3.5 rounded-full object-cover" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-fg-muted leading-relaxed line-clamp-2 break-all">
                      {hit.snippet}
                    </p>
                  </div>
                  <span className="text-[10px] text-fg-fainter flex-shrink-0 mt-0.5">
                    {fmtSearchTime(hit.createdAt)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
