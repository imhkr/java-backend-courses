"""Adds the lessons and per-lesson topic checklists suggested by the owner's class notes.
Checklists are written in our own words. The notes themselves are not copied or committed."""
import json, re

def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')

NEW = {
    "spring-boot": [
        ("Build Tool: Maven", "Beginner", ["Maven and the POM", "Dependencies, Transitive Resolution, and Exclusions", "Maven Lifecycle, Plugins, and Repositories"]),
        ("Batch Processing", "Advanced", ["Spring Batch Fundamentals", "Building a Batch Job"]),
        ("Spring AI", "Intermediate", ["Spring AI and ChatClient", "Prompt Templates and Chat Memory", "Embeddings, Vector Stores, and RAG", "Local Models with Ollama"]),
    ],
    "jpa-hibernate": [
        ("Advanced Persistence Setups", "Advanced", ["Composite Primary Keys", "Working with Multiple Databases"]),
    ],
}
index = json.load(open("courses/index.json"))
for course, chapters in NEW.items():
    path = f"courses/{course}/course.json"
    data = json.load(open(path))
    have = {c["title"] for c in data["chapters"]}
    for title, level, lessons in chapters:
        if title not in have:
            data["chapters"].append({"number": len(data["chapters"]), "title": title,
                                     "lessons": [{"slug": slug(l), "title": l, "difficulty": level} for l in lessons]})
    json.dump(data, open(path, "w"), indent=1)
    entry = next(e for e in index if e["slug"] == course)
    entry["chapters"] = len(data["chapters"]) - 1
    entry["lessons"] = sum(len(c["lessons"]) for c in data["chapters"][1:])
json.dump(index, open("courses/index.json", "w"), indent=1)

SF, SB, JPA = "spring-framework/", "spring-boot/", "jpa-hibernate/"
COVER = {
    SF+"what-is-spring": ["what a framework is: common plumbing versus your business logic", "the main modules: core, context, AOP, JDBC, ORM, web MVC, and how Boot, Data, Security, Cloud, Batch build on them"],
    SF+"the-problem-spring-solves": ["boilerplate of plain JDBC and servlets", "tight coupling through inheritance (is-a) and through 'new' inside a class (has-a)"],
    SF+"inversion-of-control-explained": ["is-a versus has-a coupling", "IoC container versus dependency injection"],
    SF+"dependency-injection-fundamentals": ["constructor, setter and field injection and when each fits", "what happens if one property gets both constructor and setter injection (setter runs later and wins)", "field injection uses reflection"],
    SF+"the-applicationcontext": ["AnnotationConfigApplicationContext", "XML configuration as legacy that you may meet in old code"],
    SF+"java-configuration-with-configuration": ["@Bean versus @Component", "@Configuration replaces XML bean files"],
    SF+"component-scanning-and-stereotypes": ["how scanning walks the base package and its sub-packages", "@Component, @Service, @Repository, @Controller, @RestController and what each really adds", "exception translation for @Repository applies to persistence exceptions"],
    SF+"constructor-vs-setter-vs-field-injection": ["trade-offs: mandatory versus optional, immutability, testing, final fields", "@Autowired is optional with a single constructor"],
    SF+"resolving-ambiguity-with-qualifier-and-primary": ["autowiring resolves BY TYPE first, then narrows with @Primary or @Qualifier, then falls back to the parameter or field name (correct the common 'byName first' claim)"],
    SF+"bean-scopes": ["singleton and prototype, eager versus lazy creation, request and session scopes in web apps", "prototype injected into a singleton"],
    SF+"the-bean-lifecycle": ["@PostConstruct and @PreDestroy come from jakarta.annotation (not javax)", "closing the context to run destroy callbacks", "prototype beans get no destroy callback"],
    SF+"jdbcclient-and-jdbctemplate": ["plain JDBC steps versus Spring JDBC", "DataSource, update and query, RowMapper"],
    SF+"declarative-transactions": ["atomicity with a money transfer", "runtime exceptions roll back by default, checked ones need rollbackFor"],
    SF+"what-is-aop": ["cross-cutting concerns: logging, security, transactions, auditing"],
    SF+"task-execution-and-scheduling": ["@Scheduled with fixed rate, fixed delay and cron"],
    SB+"profiles-for-each-environment": ["application-{profile}.yml files for dev, test, staging, prod", "ways to activate a profile and why not to hardcode it in the jar"],
    SB+"connection-pooling-with-hikaricp": ["why pooling matters", "maximum pool size, minimum idle, idle and connection timeouts"],
    SB+"connecting-to-a-database": ["datasource url, username, password from the environment", "H2 in memory and its console for practice only"],
    SB+"spring-data-jpa-repositories": ["CrudRepository versus ListCrudRepository versus JpaRepository", "save does insert or update, findById, existsById, count, delete methods"],
    SB+"derived-queries-and-query": ["findBy naming with And, GreaterThanEqual and similar", "derived deleteBy and removeBy queries DO exist", "@Query with JPQL or native SQL, @Modifying with a transaction"],
    SB+"transactions-in-boot-applications": ["rollbackFor with checked exceptions", "reads can still benefit from readOnly transactions"],
    SB+"pagination-sorting-and-filtering": ["PageRequest, Page, Sort", "page numbers start at zero"],
    SB+"logging-configuration": ["log levels, SLF4J and Logback"],
    SB+"maven-and-the-pom": ["groupId, artifactId, version, SNAPSHOT versus release, packaging", "installing Maven and the Maven wrapper", "creating a project from an archetype"],
    SB+"dependencies-transitive-resolution-and-exclusions": ["scopes", "transitive dependencies, nearest-wins conflict resolution, exclusions, mvn dependency:tree"],
    SB+"maven-lifecycle-plugins-and-repositories": ["clean, compile, test, package, verify, install, deploy", "local, central and company remote repositories (Nexus or Artifactory), credentials in settings.xml"],
    SB+"spring-batch-fundamentals": ["job, step, chunk, ItemReader, ItemProcessor, ItemWriter, JobRepository", "bulk work such as statements, imports"],
    SB+"building-a-batch-job": ["read a CSV, process, write to a database with Spring Batch 6 builders", "restart, skip and retry"],
    SB+"spring-ai-and-chatclient": ["what an LLM is, in two paragraphs", "ChatClient.Builder, prompt().user().call().content()", "API key from an environment variable, never in the repository"],
    SB+"prompt-templates-and-chat-memory": ["role, task, context, format, constraints in a prompt", "PromptTemplate", "ChatMemory and MessageChatMemoryAdvisor, conversation ids"],
    SB+"embeddings-vector-stores-and-rag": ["embeddings, vector databases, VectorStore interface", "ingest, query, retrieve, generate; why RAG is needed"],
    SB+"local-models-with-ollama": ["ollama pull, run, serve", "the Spring AI Ollama starter and configuration", "hardware limits"],
    JPA+"identifiers-and-generation-strategies": ["AUTO, IDENTITY, SEQUENCE, TABLE, UUID", "a custom generator"],
    JPA+"your-first-entity": ["@Entity, @Table, @Id, @Column"],
    JPA+"jpql-fundamentals": ["JPQL/HQL uses entity and field names, SQL uses tables and columns", "dialects translate to SQL; do not claim native SQL is always faster"],
    JPA+"manytoone-and-onetomany": ["foreign key on the many side", "default fetch types and why EAGER is a trap"],
    JPA+"onetoone-done-right": ["@JoinColumn, mappedBy, cascade, a person and passport style example"],
    JPA+"mappedsuperclass-and-auditing-fields": ["@CreationTimestamp, @UpdateTimestamp, updatable=false"],
    JPA+"specifications-and-query-by-example": ["Example.of for dynamic filters and its limits"],
    JPA+"composite-primary-keys": ["@EmbeddedId versus @IdClass, equals and hashCode"],
    JPA+"working-with-multiple-databases": ["two DataSources, two EntityManagerFactories, two transaction managers, @Primary, @EnableJpaRepositories base packages"],
    "spring-cloud-microservices/monolith-vs-microservices": ["monolith drawbacks stated honestly, including when a monolith is the better choice"],
    "spring-cloud-microservices/the-spring-cloud-toolbox": ["Ribbon is gone: Spring Cloud LoadBalancer replaces it"],
}
known = set()
for e in index:
    for c in json.load(open(f"courses/{e['slug']}/course.json"))["chapters"]:
        known |= {f"{e['slug']}/{l['slug']}" for l in c["lessons"]}
unknown = sorted(set(COVER) - known)
assert not unknown, unknown
json.dump(COVER, open("tools/coverage.json", "w"), indent=1)
print(len(COVER), "checklists;", sum(e["lessons"] for e in index), "lessons planned")
