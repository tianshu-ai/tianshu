# Ontology ERP Convention

Agent maintains TTL files in `<tenant-workspace>/ontology-erp/`.

## How it works

1. Agent creates/edits `.ttl` files using normal file tools (write_file, edit_file)
2. Plugin auto-detects changes via mtime polling
3. Changed files are reloaded into the Oxigraph store
4. Agent queries via `ontology_query` / `ontology_schema` tools

## File conventions

- All files must be valid Turtle (.ttl extension)
- Files are loaded in alphabetical order
- Later files can override earlier ones (same subject-predicate-object)
- Recommended structure:
  - `core.ttl` — classes, properties, hierarchy
  - `capabilities.ttl` — agent capability declarations  
  - `instances.ttl` — entity data (optional)

## Example

```ttl
@prefix : <https://tianshu.local/erp#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .

:Customer a owl:Class ; rdfs:label "客户" .
:Order a owl:Class ; rdfs:label "订单" .
:hasOrder rdfs:domain :Customer ; rdfs:range :Order .
```
