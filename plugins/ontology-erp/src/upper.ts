/**
 * The shared upper ontology.
 *
 * Every tenant graph gets these declarations injected before the user's
 * TTL is loaded, so `rdfs:subClassOf upper:BusinessObject` resolves. The
 * lint tool needs the same context to check a draft, hence this module.
 */

export const UPPER_TTL = `
@prefix upper: <http://tianshu.local/upper#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://tianshu.local/upper> a owl:Ontology ;
    rdfs:comment "Tianshu upper ontology — shared meta-model for all domain plugins." .

# Base classes
upper:Entity     a owl:Class ; rdfs:label "Entity" ;
    rdfs:comment "Anything that exists in the knowledge graph." .
upper:BusinessAction    a owl:Class ; rdfs:subClassOf upper:Entity ;
    rdfs:label "Business Action" ;
    rdfs:comment "A business-domain action: state transformation consuming inputs, producing outputs." .
upper:BusinessObject   a owl:Class ; rdfs:subClassOf upper:Entity ;
    rdfs:label "Business Object" ;
    rdfs:comment "A business-domain object: noun that participates in actions." .
upper:Capability a owl:Class ;
    rdfs:label "Capability" ;
    rdfs:comment "A system ability to fetch or transform data." .

# Process model properties
upper:hasInput      a owl:ObjectProperty ;
    rdfs:domain upper:BusinessAction ; rdfs:range upper:BusinessObject ;
    rdfs:label "has input" ;
    rdfs:comment "The artifact class this process consumes." .
upper:hasOutput     a owl:ObjectProperty ;
    rdfs:domain upper:BusinessAction ; rdfs:range upper:BusinessObject ;
    rdfs:label "has output" ;
    rdfs:comment "The artifact class this process produces." .
upper:preCondition  a owl:DatatypeProperty ;
    rdfs:domain upper:BusinessAction ; rdfs:range xsd:string ;
    rdfs:label "pre-condition" ;
    rdfs:comment "Conditions that must hold before the process runs." .
upper:postCondition a owl:DatatypeProperty ;
    rdfs:domain upper:BusinessAction ; rdfs:range xsd:string ;
    rdfs:label "post-condition" ;
    rdfs:comment "Conditions that hold after the process completes." .

# Binding / execution
upper:Binding       a owl:Class ;
    rdfs:label "Binding" ;
    rdfs:comment "Connects a Process to its execution mechanism." .
upper:executesVia   a owl:ObjectProperty ;
    rdfs:domain upper:Binding ; rdfs:range upper:Capability ;
    rdfs:label "executes via" ;
    rdfs:comment "The capability/mechanism that implements this binding." .
upper:triggerCondition a owl:DatatypeProperty ;
    rdfs:domain upper:Binding ; rdfs:range xsd:string ;
    rdfs:label "trigger condition" ;
    rdfs:comment "When this binding should fire (data condition, event, etc.)." .

# Data access
upper:DataAccess    a owl:Class ;
    rdfs:label "Data Access" ;
    rdfs:comment "How to fetch live data for an entity type." .
upper:providesData  a owl:ObjectProperty ;
    rdfs:domain upper:DataAccess ; rdfs:range upper:Entity ;
    rdfs:label "provides data for" .
`;
