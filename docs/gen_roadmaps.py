"""Regenerates courses/*/course.json and courses/index.json. Never touches lessons/quizzes/thumbs."""
import json, re, os
def slug(s): return re.sub(r'[^a-z0-9]+','-',s.lower()).strip('-')
C = {
"spring-framework": ("Spring Framework", "The core of Spring: IoC, dependency injection, beans, AOP, events, and the abstractions everything else is built on.", [
 ("Introduction to Spring", ["What is Spring?","The Problem Spring Solves","The Spring Ecosystem Map"]),
 ("Inversion of Control", ["Inversion of Control Explained","Dependency Injection Fundamentals","The ApplicationContext","Your First Spring Application"]),
 ("Configuring Beans", ["Java Configuration with @Configuration","Component Scanning and Stereotypes","Constructor vs Setter vs Field Injection","Resolving Ambiguity with @Qualifier and @Primary","Conditional Beans and Profiles"]),
 ("Bean Lifecycle and Scopes", ["Bean Scopes","The Bean Lifecycle","BeanPostProcessor and BeanFactoryPostProcessor","Lazy Initialization and Startup Order","Circular Dependencies"]),
 ("Environment and Properties", ["The Environment Abstraction","Property Sources and @Value","Type-Safe Configuration","Resources and Resource Loading"]),
 ("Aspect-Oriented Programming", ["What is AOP?","Proxies: JDK vs CGLIB","Writing Aspects with @Aspect","Pointcut Expressions","The Self-Invocation Trap"]),
 ("Events and Infrastructure", ["Application Events","Task Execution and Scheduling","Caching Abstraction","SpEL: Spring Expression Language","Validation with Jakarta Bean Validation"]),
 ("Data Access Foundations", ["JdbcClient and JdbcTemplate","Declarative Transactions","Transaction Propagation and Isolation","Exception Translation"]),
 ("Spring MVC Internals", ["The DispatcherServlet","Controllers and Handler Mapping","Request Binding and Message Converters","Exception Handling with @ControllerAdvice","Filters vs Interceptors"]),
 ("Modern Spring", ["HTTP Clients: RestClient and HTTP Interfaces","Resilience with @Retryable and @ConcurrencyLimit","Null Safety with JSpecify","Virtual Threads in Spring","AOT and GraalVM Native Images"]),
 ("Testing Spring Code", ["The Spring TestContext Framework","Context Caching and Test Slices","Mocking Beans with @MockitoBean"]),
]),
"spring-boot": ("Spring Boot", "Build production-grade Spring applications fast: auto-configuration, REST APIs, data, security, testing, observability, and deployment.", [
 ("Introduction to Spring Boot", ["What is Spring Boot?","Spring vs Spring Boot","Creating Your First Boot Application"]),
 ("How Boot Works", ["Starters and Dependency Management","Auto-Configuration Explained","Conditional Annotations Deep Dive","The SpringApplication Startup Sequence","Writing Your Own Starter"]),
 ("Configuration", ["application.yml and Property Precedence","@ConfigurationProperties","Profiles for Each Environment","Externalized Config and Secrets","Logging Configuration"]),
 ("Building REST APIs", ["Your First REST Controller","Request Mapping, Params, and Bodies","Validation and Error Responses","ProblemDetail and Global Exception Handling","API Versioning","Pagination, Sorting, and Filtering","OpenAPI Documentation"]),
 ("Data with Spring Boot", ["Connecting to a Database","Spring Data JPA Repositories","Derived Queries and @Query","Database Migrations with Flyway","Transactions in Boot Applications","Connection Pooling with HikariCP"]),
 ("Calling Other Services", ["RestClient","Declarative HTTP Interfaces","Timeouts, Retries, and Fallbacks"]),
 ("Spring Security", ["How Spring Security Works","The SecurityFilterChain","Authentication with Users and Passwords","JWT and OAuth2 Resource Server","Method Security","CORS and CSRF"]),
 ("Async and Messaging", ["@Async and Virtual Threads","Scheduling Jobs","Messaging with Kafka","Messaging with RabbitMQ"]),
 ("Caching and Performance", ["Caching with Redis","Profiling a Slow Endpoint","Startup Time and Memory"]),
 ("Testing", ["Testing Strategy for Boot Apps","@WebMvcTest and MockMvcTester","@DataJpaTest","Integration Tests with Testcontainers","Contract and End-to-End Tests"]),
 ("Observability", ["Spring Boot Actuator","Metrics with Micrometer","Distributed Tracing","Health Checks and Probes"]),
 ("Production Deployment", ["Packaging: Jars and Layers","Containerizing with Buildpacks and Docker","Running on Kubernetes","Graceful Shutdown","GraalVM Native Builds","Production Checklist"]),
]),
"jpa-hibernate": ("JPA and Hibernate", "Master Jakarta Persistence and Hibernate ORM: mapping, relationships, the persistence context, fetching, transactions, and performance.", [
 ("Introduction to ORM", ["What is ORM?","JPA vs Hibernate vs Spring Data JPA","The Object-Relational Mismatch"]),
 ("Getting Started", ["Setting Up Hibernate with Spring Boot","Your First Entity","The EntityManager"]),
 ("Entity Mapping", ["Identifiers and Generation Strategies","Basic Types and Column Mapping","Enums, Dates, and Converters","Embeddables and Value Objects","Records and Immutable Data"]),
 ("The Persistence Context", ["Entity States and Lifecycle","Dirty Checking and Flushing","persist, merge, remove, and detach","The First-Level Cache"]),
 ("Relationships", ["@ManyToOne and @OneToMany","Bidirectional Associations and Owning Sides","@OneToOne Done Right","@ManyToMany and Join Entities","Cascades and Orphan Removal"]),
 ("Inheritance Mapping", ["Single Table Inheritance","Joined and Table-per-Class","@MappedSuperclass and Auditing Fields"]),
 ("Querying", ["JPQL Fundamentals","The Criteria API","Native SQL Queries","Projections and DTOs","Pagination Done Right"]),
 ("Fetching and Performance", ["Lazy vs Eager Loading","The N+1 Problem","Fetch Joins and Entity Graphs","LazyInitializationException and Open Session in View","Batch Fetching and Batch Inserts","Measuring What Hibernate Does"]),
 ("Transactions and Concurrency", ["Transactions and the Persistence Context","Optimistic Locking with @Version","Pessimistic Locking","Long Conversations and Detached Entities"]),
 ("Caching", ["The Second-Level Cache","The Query Cache","When Not to Cache"]),
 ("Spring Data JPA", ["Repositories in Depth","Specifications and Query by Example","Auditing with Spring Data","Common Spring Data Pitfalls"]),
 ("Production Patterns", ["Schema Management in Production","Multi-Tenancy","Soft Deletes and Filters","Testing the Persistence Layer"]),
]),
"spring-cloud-microservices": ("Spring Cloud and Microservices", "Design and run Spring microservices: Eureka service discovery, gateways, config, resilience, messaging, tracing, and Kubernetes.", [
 ("Introduction to Microservices", ["What are Microservices?","Monolith vs Microservices","The Spring Cloud Toolbox"]),
 ("Designing Services", ["Finding Service Boundaries","Database per Service","Synchronous vs Asynchronous Communication","API Contracts Between Services"]),
 ("Service Discovery with Eureka", ["Why Service Discovery?","Running a Eureka Server","Registering Eureka Clients","Client-Side Load Balancing","Eureka in Production","Eureka vs Kubernetes DNS vs Consul"]),
 ("Inter-Service Communication", ["HTTP Interfaces with Load Balancing","OpenFeign","Propagating Headers and Context"]),
 ("API Gateway", ["The API Gateway Pattern","Spring Cloud Gateway Routes","Gateway Filters","Rate Limiting at the Edge","Authentication at the Gateway"]),
 ("Centralized Configuration", ["Spring Cloud Config Server","Refreshing Configuration at Runtime","Secrets with Vault"]),
 ("Resilience", ["Failure in Distributed Systems","Circuit Breakers with Resilience4j","Retries, Timeouts, and Bulkheads","Designing Fallbacks"]),
 ("Event-Driven Microservices", ["Spring Cloud Stream","The Outbox Pattern","Sagas and Distributed Transactions","Idempotent Consumers"]),
 ("Observability", ["Distributed Tracing Across Services","Centralized Logging","Metrics and Dashboards","Debugging a Distributed Failure"]),
 ("Security", ["OAuth2 Across Services","Service-to-Service Authentication","Securing Eureka and Config Server"]),
 ("Deployment", ["Containerizing a Microservice System","Spring Cloud on Kubernetes","Deployment Strategies: Blue-Green and Canary","Testing Microservices"]),
 ("Capstone", ["Building an Order Platform: Architecture","Building an Order Platform: Implementation","Building an Order Platform: Production Readiness"]),
]),
}
levels=["Beginner","Intermediate","Advanced"]
idx=[]
for cs,(title,desc,chs) in C.items():
    n=len(chs); chapters=[{"number":0,"title":"Welcome","lessons":[{"slug":"course-roadmap","title":"Course Roadmap","difficulty":"Beginner","special":"roadmap"}]}]
    total=0
    for i,(ct,ls) in enumerate(chs,1):
        d=levels[0] if i<=n//3 else levels[1] if i<=2*n//3+1 else levels[2]
        chapters.append({"number":i,"title":ct,"lessons":[{"slug":slug(l),"title":l,"difficulty":d} for l in ls]}); total+=len(ls)
    for sub in ("lessons","quizzes","thumbs"): os.makedirs(f"courses/{cs}/{sub}",exist_ok=True)
    json.dump({"slug":cs,"title":title,"description":desc,"chapters":chapters},open(f"courses/{cs}/course.json","w"),indent=1)
    idx.append({"slug":cs,"title":title,"description":desc,"lessons":total,"chapters":n})
    print(cs,n,"chapters",total,"lessons")
json.dump(idx,open("courses/index.json","w"),indent=1)
