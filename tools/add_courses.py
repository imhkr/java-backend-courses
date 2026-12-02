"""Adds the rest of the Java backend stack as new courses. Run from the repo root; safe to run again.

Each chapter line is "Title | Level | Lesson; Lesson; ...". Level: B(eginner), I(ntermediate), A(dvanced).
"""
import json, os, re

LEVEL = {"B": "Beginner", "I": "Intermediate", "A": "Advanced"}


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')


COURSES = {
    "core-java": ("Core Java", "The language and the JVM from first principles to virtual threads, garbage collection and tuning.", """
Language Foundations | B | How Java Runs: JDK, JRE and JVM; Primitives, Wrappers and Autoboxing; Strings and the String Pool; Pass-by-Value and References
Object-Oriented Java | B | Classes, Constructors and Initialisation Order; Inheritance and Polymorphism; Interfaces vs Abstract Classes; equals, hashCode and toString; Immutability and final
Generics and Types | I | Generics Fundamentals; Wildcards and PECS; Type Erasure; Enums and Annotations; Reflection
Collections | I | The Collections Framework; ArrayList vs LinkedList; HashMap Internals; TreeMap, LinkedHashMap and Sets; Queues, Deques and PriorityQueue; Iterators and Fail-Fast Behaviour; Concurrent Collections
Functional Java | I | Lambdas and Functional Interfaces; Streams Fundamentals; Collectors and Grouping; Optional; Parallel Streams
Errors and I/O | I | Exceptions Done Right; try-with-resources; Files and NIO; Serialization and Its Risks; The java.time API
Modern Java | I | Records; Sealed Classes and Interfaces; Pattern Matching and Switch Expressions; Text Blocks and var; Modules; From Java 8 to Java 25
Concurrency | A | Threads and the Java Memory Model; synchronized, volatile and happens-before; Locks and Atomics; Executors and Thread Pools; CompletableFuture; Deadlocks, Races and Thread Dumps; Virtual Threads; Structured Concurrency and Scoped Values
JVM Internals | A | Class Loading; Heap, Stack and Metaspace; Garbage Collectors: G1 and ZGC; The JIT Compiler; Finding Memory Leaks; Profiling with JFR
"""),
    "design-patterns": ("Design Principles and Patterns", "SOLID, the patterns interviewers ask about, and where Spring uses each of them.", """
Principles | B | SOLID Principles; Composition over Inheritance; Coupling, Cohesion and Clean Code
Creational Patterns | I | Singleton; Factory Method and Abstract Factory; Builder; Prototype
Structural Patterns | I | Adapter and Facade; Decorator; Proxy; Composite
Behavioural Patterns | I | Strategy; Template Method; Observer; Chain of Responsibility; Command and State
Backend Architecture | A | Layered, Hexagonal and Clean Architecture; Domain-Driven Design Basics; DTOs, Mappers and Boundaries; REST API Design
"""),
    "spring-security": ("Spring Security", "Authentication, authorization, the filter chain, JWT, OAuth2 and the attacks they stop.", """
Foundations | B | Authentication vs Authorization; The Security Filter Chain; Your First SecurityFilterChain; SecurityContext and the Principal
Authentication | I | UserDetailsService and Database Users; Password Encoding; AuthenticationManager and Providers; Form Login and HTTP Basic; Sessions and Remember-Me; One-Time Tokens and Passkeys
Authorization | I | Request Authorization Rules; Roles and Authorities; Method Security; Domain Object and Custom Permissions
Web Attacks and Defences | I | CSRF; CORS; Session Fixation and Security Headers; Injection and XSS in Spring Apps; Rate Limiting and Brute Force
Tokens and OAuth2 | A | JWT Structure and Pitfalls; Stateless APIs with a Resource Server; Refresh Tokens and Revocation; OAuth2 Flows; Login with OAuth2 and OpenID Connect; Spring Authorization Server
Production Security | A | Multiple Filter Chains; Custom Filters and Exception Handling; Securing Microservice Calls; Secrets Management; Testing Secured Applications
"""),
    "java-testing": ("Testing Java Applications", "JUnit, Mockito, Spring test slices, Testcontainers and the habits that keep a suite trustworthy.", """
Foundations | B | Why and What to Test; JUnit Fundamentals; Parameterized and Nested Tests; Assertions with AssertJ
Test Doubles | I | Mocks, Stubs, Spies and Fakes; Mockito in Practice; Mocking Pitfalls
Testing Spring Applications | I | Test Slices: Web and Data; MockMvc and RestTestClient; Full Context Tests and Context Caching; Testing Security
Real Dependencies | A | Testcontainers; Database Test Data and Isolation; Stubbing HTTP Services with WireMock; Testing Kafka Consumers; Testing Asynchronous Code
Quality | A | Test-Driven Development; Coverage and Mutation Testing; Flaky Tests; Contract and Load Testing
"""),
    "sql-databases": ("SQL and Databases", "SQL, indexes, transactions and migrations, the way a Java backend developer needs them.", """
SQL Foundations | B | Relational Modelling and Keys; SELECT, WHERE and Ordering; Joins; Grouping and Aggregation; Subqueries and CTEs
Advanced SQL | I | Window Functions; Normalisation and Denormalisation; Constraints and Data Integrity; Upserts and Batch Writes
Performance | A | How Indexes Work; Composite and Covering Indexes; Reading Query Plans; Pagination at Scale; Partitioning, Replication and Sharding
Transactions | A | ACID; Isolation Levels and Anomalies; Locking and Deadlocks; MVCC
Java and the Database | I | JDBC Fundamentals; Connection Pools with HikariCP; Schema Migrations with Flyway and Liquibase; SQL vs NoSQL and MongoDB Basics
"""),
    "kafka": ("Apache Kafka and Messaging", "Topics, partitions, consumer groups, delivery guarantees and Spring Kafka.", """
Foundations | B | Why Messaging; Topics, Partitions and Offsets; Brokers, Replication and KRaft
Producers and Consumers | I | Producers, Keys and Batching; Consumer Groups and Rebalancing; Offset Commits; Serialization and Schema Evolution
Reliability | A | Delivery Guarantees; Idempotent Producers and Transactions; Retries and Dead Letter Topics; Ordering and Duplicates
Spring Kafka | I | Producing with KafkaTemplate; KafkaListener in Depth; Error Handling in Spring Kafka
Operating Kafka | A | Partition Sizing and Throughput; Consumer Lag and Monitoring; Kafka Streams Basics; RabbitMQ vs Kafka
"""),
    "redis": ("Redis and Caching", "Redis data structures, caching strategies, locks and rate limiting from Java.", """
Foundations | B | What Redis Is and Why It Is Fast; Core Data Structures; Expiry and Eviction
Caching | I | Cache-Aside, Write-Through and Write-Behind; Cache Invalidation; Stampede, Penetration and Avalanche
Redis with Spring | I | Spring Data Redis; Spring Cache with Redis; Sessions in Redis
Patterns | A | Distributed Locks; Rate Limiting; Pub/Sub and Streams
Production | A | Persistence: RDB and AOF; Replication, Sentinel and Cluster
"""),
    "build-and-git": ("Git, Maven and Gradle", "Version control and build tooling every Java team relies on.", """
Git Foundations | B | How Git Stores History; Commits, Branches and Merging; Remotes, Pull and Push
Team Git | I | Rebase and Interactive Rebase; Resolving Conflicts; Undoing Mistakes Safely; Branching Strategies and Pull Requests
Maven | I | Multi-Module Maven Projects; Dependency Management and BOMs; Profiles, Properties and Reproducible Builds
Gradle | I | Gradle Fundamentals; Dependencies and Version Catalogs; Tasks, Plugins and the Build Cache; Maven vs Gradle
"""),
    "docker": ("Docker", "Containers for Java applications: images, Dockerfiles, networking, Compose and security.", """
Foundations | B | Containers vs Virtual Machines; Images, Containers and Registries; Essential Docker Commands
Building Images | I | Writing a Dockerfile; Layers and the Build Cache; Multi-Stage Builds; Containerising a Spring Boot Application; Jib and Cloud Native Buildpacks
Running Containers | I | Environment Variables and Configuration; Volumes and Persistence; Container Networking; Health Checks, Restarts and Signals
Compose | I | Docker Compose Fundamentals; A Local Stack: App, Database, Cache and Broker; Spring Boot Docker Compose Support
Production | A | JVM Memory and CPU in Containers; Image Security and Scanning; Debugging a Failing Container; Namespaces and cgroups Underneath
"""),
    "kubernetes": ("Kubernetes", "Deploy and operate Java services: workloads, networking, configuration, scaling and troubleshooting.", """
Foundations | B | Why Kubernetes; Architecture and the Control Plane; kubectl and Declarative YAML; Pods
Workloads | I | Deployments and ReplicaSets; Rolling Updates and Rollbacks; StatefulSets; DaemonSets, Jobs and CronJobs
Networking | I | Services; DNS and Service Discovery; Ingress and the Gateway API; Network Policies
Configuration and Storage | I | ConfigMaps; Secrets; Volumes and PersistentVolumeClaims; Namespaces
Running Java Well | A | Liveness, Readiness and Startup Probes; Requests, Limits and JVM Sizing; Graceful Shutdown; Autoscaling; Scheduling, Affinity and Disruption Budgets
Operations | A | RBAC and ServiceAccounts; Pod Security; Troubleshooting CrashLoopBackOff and Friends; Helm; GitOps with Argo CD; Logs, Metrics and Debugging in a Cluster
"""),
    "github-actions": ("CI/CD with GitHub Actions", "From a first workflow to tested, secured and automated deployments of Java services.", """
Foundations | B | CI and CD Explained; Workflows, Jobs and Steps; Events and Triggers; Runners
Building Java | I | Building and Testing a Java Project; Caching Dependencies; Matrix Builds; Artifacts and Test Reports; Service Containers for Integration Tests
Reuse and Control | I | Expressions, Contexts and Outputs; Reusable Workflows and Composite Actions; Environments and Approvals
Delivery | A | Building and Pushing Docker Images; Deploying to Kubernetes; Release Versioning and Tags; Blue-Green and Canary Releases
Security | A | Secrets and Permissions; OpenID Connect for Cloud Credentials; Supply Chain Security and Pinning Actions; Debugging Failed Workflows
"""),
    "observability": ("Observability and Production", "Logs, metrics, traces, alerting and incident debugging for Java services.", """
Foundations | B | Logs, Metrics and Traces; Structured Logging and Correlation Ids
Metrics | I | Micrometer Fundamentals; Prometheus and PromQL; Grafana Dashboards
Tracing | I | Distributed Tracing; OpenTelemetry with Java
Operating | A | SLOs and Alerting; Health Endpoints and Actuator in Production; Centralised Logging; Debugging Latency; Debugging Memory and CPU in Production
"""),
    "spring-ai": ("Spring AI", "Build LLM features in Spring: ChatClient, structured output, tool calling, RAG, MCP, agents and running them in production.", """
Foundations | B | What Spring AI Is; How Large Language Models Work; Your First ChatClient Application; Chat Models, Providers and Portability
Prompting and Responses | I | Messages, Roles and Prompts; Prompt Templates and Few-Shot Prompting; Structured Output; Streaming Responses; Images and Audio
Advisors and Memory | I | The Advisor Chain; Chat Memory; Persistent Chat Memory
Tool Calling | I | Tool Calling Fundamentals; The Tool Execution Loop; Securing Tools and Human Approval
Retrieval Augmented Generation | A | Embeddings and Similarity Search; Vector Stores with pgvector; Document Ingestion and Chunking; Building a RAG Pipeline; Improving Retrieval Quality
Model Context Protocol | A | MCP Fundamentals; Building an MCP Server; Building an MCP Client; Securing MCP Servers
Agents | A | Agentic Workflow Patterns; Building a Tool-Using Agent
Production | A | Testing and Evaluating AI Features; Observability, Tokens and Cost; Timeouts, Retries and Rate Limits; Prompt Injection and Guardrails; Local and Self-Hosted Models
"""),
}

index = json.load(open("courses/index.json"))
for course, (title, description, outline) in COURSES.items():
    base = f"courses/{course}"
    if os.path.exists(f"{base}/course.json"):
        continue
    chapters = [{"number": 0, "title": "Welcome", "lessons": [
        {"slug": "course-roadmap", "title": "Course Roadmap", "difficulty": "Beginner", "special": "roadmap"}]}]
    for line in outline.strip().splitlines():
        name, level, lessons = (part.strip() for part in line.split("|"))
        chapters.append({"number": len(chapters), "title": name, "lessons": [
            {"slug": slug(l.strip()), "title": l.strip(), "difficulty": LEVEL[level]} for l in lessons.split(";")]})
    slugs = [l["slug"] for c in chapters for l in c["lessons"]]
    assert len(slugs) == len(set(slugs)), f"duplicate lesson in {course}"
    os.makedirs(f"{base}/lessons", exist_ok=True)
    json.dump({"slug": course, "title": title, "description": description, "chapters": chapters},
              open(f"{base}/course.json", "w"), indent=1)
    json.dump([], open(f"{base}/written.json", "w"))
    index.append({"slug": course, "title": title, "description": description,
                  "lessons": len(slugs) - 1, "chapters": len(chapters) - 1})
json.dump(index, open("courses/index.json", "w"), indent=1)
print(len(index), "courses,", sum(c["lessons"] for c in index), "lessons")
