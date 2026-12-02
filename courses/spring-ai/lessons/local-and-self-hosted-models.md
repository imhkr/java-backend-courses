# Local and Self-Hosted Models

At 9:10, a support engineer pastes a delivery ticket into your Spring application. It sends the text to a hosted text generator and returns a useful draft. The next ticket contains a customer address, and the engineer stops: is this application allowed to send that text to the provider?

You install Ollama, a server that loads language models and runs them on demand. Your Java application sends the ticket to Ollama on the same laptop instead. You get a draft without sending the ticket to the hosted provider, but the first request takes longer because Ollama has to load the model.

The team puts Ollama on a shared machine. Now a long ticket from one engineer can delay a short ticket from another. The Java application has plenty of free memory, but the machine generating the text is full. Moving the model changed which machine you have to measure and which failures you have to handle.

You keep the same summary endpoint, cap how many requests it can send at once, and check that a new model is loaded and usable before routing traffic to it. The team can now choose where ticket text goes without pretending that the new server has unlimited capacity.

**Local inference generates model output on your own machine, while self-hosted inference generates it on infrastructure your team operates rather than at a provider’s managed endpoint.**

## Choose Where Inference Runs

A language model uses learned numbers, called *weights*, to predict the next piece of text. A *tokenizer* converts text to tokens, the units the model reads and generates; a token can be a whole word, part of a word, or punctuation. A *model server* loads the weights, takes requests over a network interface, and runs the computation. Ollama is that server in this lesson. It is a separate process from the Spring application even when both run on the same laptop.

The placement question is not just “Can I run this model?” It is “Where can this ticket go, and who will keep that destination available?” A laptop is an easy place to develop against synthetic tickets. A team-operated server lets several application instances share a model and gives you control over the network path and release schedule. A managed endpoint can still be the better production choice if the data is permitted there and your team does not want to operate inference capacity.

```mermaid
flowchart TD
    A["Choose placement"]
    A -->|"One developer"| B["Laptop Ollama"]
    A -->|"Team operates service"| C["Private Ollama"]
    A -->|"Provider operates service"| D["Managed endpoint"]
```
1. **Choose placement** starts with the permitted path for ticket data and the team responsible for keeping inference available.
2. **Laptop Ollama** serves one developer. Java and Ollama are separate processes on the same machine and can communicate over its loopback address.
3. **Private Ollama** serves the team over a restricted network. The team operates the model server, storage, and compute.
4. **Managed endpoint** puts operations on the provider side, subject to the provider’s limits and your agreement about data handling.

Start with Ollama on the same machine as Java. Loopback, `127.0.0.1`, is an address that points back to the caller’s own network environment. Run `serve` in one terminal if Ollama is not already running; then pull a small model in another. The pull downloads the model, so do it while network access is allowed. It does not send a ticket for inference.

```bash
# Terminal 1, only if Ollama is not already running
OLLAMA_HOST=127.0.0.1:11434 ollama serve
```

```bash
# Terminal 2
ollama pull llama3.2:3b
ollama list

curl --fail-with-body --max-time 60 \
  -H 'Content-Type: application/json' \
  --data '{"model":"llama3.2:3b","messages":[{"role":"user","content":"Summarize: Order 4812 shipped Monday and has no tracking scan since Tuesday."}],"stream":false,"options":{"num_predict":96}}' \
  http://127.0.0.1:11434/api/chat
```

This direct request tests the address, the model name, and the server before Java enters the picture. `stream: false` asks Ollama to return one completed response rather than send pieces as it generates them. `num_predict` caps the number of generated tokens. It does not cap how many tokens the model reads or how long the request waits. The model in this lab is a starting point for synthetic tickets, not a recommendation to deploy it without evaluating it.

**Key points**
- Local inference still crosses a process boundary when Java calls Ollama.
- Choose placement based on both the data path and who operates the service.
- Test the model server directly before debugging the Spring application.

## Build a Bounded Ticket Summarizer

The endpoint accepts `POST /tickets/summary` with a ticket string and returns a draft summary. A *slot* permits one active Java call to the model. Start with one slot per application instance. Using one slot makes overload easy to see in the lab; it is not a sizing recommendation for your hardware.

```mermaid
flowchart TD
    A["Ticket JSON"] --> B["Ticket controller"]
    B --> C["Ticket check"]
    C -->|"Invalid"| D["400 response"]
    C -->|"Valid"| E["Slot gate"]
    E -->|"Full"| F["503 response"]
    E -->|"Admitted"| G["Model call"]
    G -->|"Usable text"| H["Draft JSON"]
```
1. **Ticket JSON** carries the ticket text to the **Ticket controller**, which receives it as a Java record.
2. The **Ticket controller** passes the text to the **Ticket check**. Invalid text yields a **400 response** before a model slot is taken.
3. Valid text goes to the **Slot gate**. If all slots are occupied, the caller gets a **503 response** rather than joining a waiting line in Java.
4. An admitted request makes a **Model call**. If it returns usable text, the controller writes **Draft JSON**. The service releases the slot whether the call succeeds or fails.

Use the Ollama starter and import the Spring AI bill of materials, a Maven dependency that supplies consistent Spring AI artifact versions. Put the Java classes under `src/main/java/com/example/localmodel` and the configuration in `src/main/resources/application.yml`.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>ticket-summary</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>2.1.0</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-model-ollama</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

```yaml
server:
  address: "${APP_BIND_ADDRESS:127.0.0.1}"
spring:
  ai:
    model:
      chat: "none"
      embedding: "none"
app:
  inference:
    base-url: "${OLLAMA_BASE_URL:http://127.0.0.1:11434}"
    model: "llama3.2:3b"
    max-in-flight: 1
```

The `spring.ai.model` settings turn off automatic chat and embedding model creation. The example builds its own chat model so you can see which HTTP transport applies the timeouts. The three settings under `app.inference` belong to this application, not to the Ollama starter.

```java
package com.example.localmodel;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class TicketApplication {
    public static void main(String[] args) {
        SpringApplication.run(TicketApplication.class, args);
    }
}
```

```java
package com.example.localmodel;

import org.springframework.ai.ollama.OllamaChatModel;
import org.springframework.ai.ollama.api.OllamaApi;
import org.springframework.ai.ollama.api.OllamaChatOptions;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class OllamaConfiguration {
    @Bean
    OllamaChatModel ticketChatModel(
            @Value("${app.inference.base-url}") String baseUrl,
            @Value("${app.inference.model}") String model) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(2_000);
        requests.setReadTimeout(20_000); // A read timeout, not a total request deadline.

        var api = OllamaApi.builder()
                .baseUrl(baseUrl)
                .restClientBuilder(RestClient.builder().requestFactory(requests))
                .build();

        return OllamaChatModel.builder()
                .ollamaApi(api)
                .options(OllamaChatOptions.builder()
                        .model(model)
                        .numPredict(96)
                        .build())
                .build();
    }
}
```

A connect timeout limits how long the transport waits to establish a connection. A read timeout limits a blocking read, not the duration of the whole operation. These are lab values. A cold request can exceed the read timeout even when the server is healthy. The caller may also have its own deadline; neither timeout proves that generation stopped at Ollama.

Here is the tempting implementation. It calls the model once per request, but the model can receive as many simultaneous calls as the web application can start. This example class is not registered as a Spring bean.

```java
package com.example.localmodel;

import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.prompt.Prompt;

public final class UnboundedTicketSummarizer {
    private final ChatModel chatModel;

    public UnboundedTicketSummarizer(ChatModel chatModel) {
        this.chatModel = chatModel;
    }

    public ChatResponse summarize(Prompt prompt) {
        return chatModel.call(prompt); // Every arriving request can start a model call.
    }
}
```

Use a `Semaphore`, a thread-safe counter of permits, to bound calls. `tryAcquire()` either takes a permit immediately or returns `false`. This matters when there is no benefit to letting a large group of web requests wait for the same small inference server.

```java
package com.example.localmodel;

import java.util.List;
import java.util.concurrent.Semaphore;
import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.Generation;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class BoundedTicketSummarizer {
    private static final int MAX_TICKET_LENGTH = 4_000;
    private static final String INSTRUCTION = """
            Draft a support-ticket summary in no more than two sentences.
            Preserve order references and report only facts found in the ticket.
            Do not propose or perform any action.
            """;

    private final ChatModel chatModel;
    private final Semaphore slots;

    public BoundedTicketSummarizer(
            ChatModel chatModel,
            @Value("${app.inference.max-in-flight}") int maxInFlight) {
        if (maxInFlight < 1) {
            throw new IllegalArgumentException("max-in-flight must be positive");
        }
        this.chatModel = chatModel;
        this.slots = new Semaphore(maxInFlight);
    }

    public String summarize(String ticket) {
        if (ticket == null || ticket.length() > MAX_TICKET_LENGTH || ticket.isBlank()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "Provide nonblank ticket text of at most 4000 UTF-16 code units");
        }
        if (!slots.tryAcquire()) { // Reject excess work instead of queueing in Java.
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "Summary capacity is busy");
        }

        try {
            var prompt = new Prompt(List.of(new SystemMessage(INSTRUCTION),
                    new UserMessage(ticket)));
            Generation generation = chatModel.call(prompt).getResult();
            String summary = generation == null ? null : generation.getOutput().getText();
            if (summary == null || summary.isBlank()) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                        "The model returned no summary");
            }
            return summary;
        }
        finally {
            slots.release();
        }
    }
}
```

```java
package com.example.localmodel;

import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class TicketController {
    private final BoundedTicketSummarizer summarizer;

    public TicketController(BoundedTicketSummarizer summarizer) {
        this.summarizer = summarizer;
    }

    @PostMapping("/tickets/summary")
    public SummaryResponse summarize(@RequestBody TicketRequest request) {
        return new SummaryResponse(summarizer.summarize(request.ticket()));
    }

    public record TicketRequest(String ticket) {}

    public record SummaryResponse(String summary) {}
}
```

The length check counts the units used by `String.length()`, not bytes on the wire or model tokens. It runs after Spring has parsed the JSON. A shared deployment also needs a request-body byte limit at its ingress, the point where requests enter the deployment. The example maps empty model output to `502`; it leaves transport exceptions to the framework’s default error handling. Define a stable error mapping at a production API boundary rather than passing upstream error details through to callers.

```bash
mvn spring-boot:run
```

```bash
curl --fail-with-body --max-time 25 \
  -H 'Content-Type: application/json' \
  --data '{"ticket":"Order 4812 shipped Monday. The tracking page has shown no new scan since Tuesday."}' \
  http://127.0.0.1:8080/tickets/summary
```

**Key points**
- Bound active model calls separately from web-server concurrency.
- Cap model output, bound input, and set transport timeouts; each controls a different resource.
- Release the Java permit on every exit, including when the HTTP call fails.

## Under the Hood

### What exists before the first request

`SpringApplication.run` builds the application context. Spring calls the `ticketChatModel` bean method to create an `OllamaChatModel` with default model options and an `OllamaApi` that uses the configured `RestClient` for synchronous calls. The model name is a string in Java. The weights do not live in the Java heap. This application neither downloads the model nor sends a generation request from the bean method, so successful Spring startup does not prove that Ollama is reachable or that the configured model exists.

Spring constructs `BoundedTicketSummarizer` with the model and one `Semaphore` for the bean instance. Every servlet request handled by that instance competes for the same permits. Spring MVC’s `RequestMappingHandlerMapping` records which controller method handles `POST /tickets/summary`; it does not open a new connection to Ollama for each mapping.

### What happens on the request thread

```mermaid
sequenceDiagram
    participant M as MVC
    participant S as Summarizer
    participant C as ChatModel
    participant H as OllamaApi
    participant R as Ollama
    M->>S: Pass ticket text
    S->>C: call with Prompt
    C->>H: Send provider request
    H->>R: POST /api/chat
    R-->>H: Return generated JSON
    H-->>C: Return decoded response
    C-->>S: Return ChatResponse
    S-->>M: Release slot and return text
```
1. **MVC** routes the request through `DispatcherServlet` to the controller. After Spring converts the incoming JSON to `TicketRequest`, the controller passes its ticket text to **Summarizer**.
2. **Summarizer** validates the text and acquires a permit. On the successful path shown, it builds a `Prompt` from a list containing one `SystemMessage` and one `UserMessage`, then calls **ChatModel** on the servlet request thread.
3. **ChatModel** is `OllamaChatModel` in this application. Its `call(Prompt)` converts the messages and effective options to a provider request and hands that request to **OllamaApi**.
4. **OllamaApi** uses `RestClient` to send `POST /api/chat` to **Ollama**. The request body carries the model name, the ordered messages and their roles, and the generation options. The call uses a single response, not a stream.
5. **Ollama** obtains a loaded model or loads it, runs generation, and returns generated JSON to **OllamaApi**. It may have to wait for execution capacity before it can begin.
6. **OllamaApi** reads the HTTP response into the provider response type and returns it to **ChatModel**.
7. **ChatModel** adapts the result to Spring AI’s `ChatResponse`. **Summarizer** reads the `Generation` and extracts text from its assistant message.
8. **Summarizer** releases the permit before returning the text to **MVC**. The controller wraps it in `SummaryResponse`, which MVC writes as JSON.

The application’s request thread waits during the synchronous HTTP call. It does not run the model. CPU cores and, where configured, a graphics processing unit (GPU) on the inference host perform the model computation. Adding more servlet threads can let more callers reach the slot gate, but it does not increase the number of tokens that the inference host can generate per second.

### What happens on the inference host

On a cold request, the runner, the execution process that performs inference, must make the weights available in memory before it can generate text. A warm request can reuse weights already loaded. Model files on disk, weights resident in host or GPU memory, and memory used by an active request are three different resources. A larger model store buys room for more files, not necessarily room to run those models together.

Ollama’s chat handler formats the messages using the model’s chat template. The runner tokenizes the resulting prompt for inference. It processes the input in a phase called *prefill*. As it processes tokens, it can retain intermediate attention data in a *key-value cache*, so it does not have to recompute that data for earlier tokens at every generation step. Those cached values are separate from the weights. Long inputs and multiple active sequences can increase memory demand even when they all use the same weights.

In *decoding*, the runner chooses the next token, adds it to the sequence, and repeats until a stop condition or the output cap is reached. For this non-streaming call, the Java caller does not receive individual tokens. That distinction explains why trimming long tickets can reduce work even if summaries are already capped, and why an HTTP connection that opened quickly can still sit waiting for its response.

### See It Yourself

Set a breakpoint in `BoundedTicketSummarizer.summarize` at `chatModel.call(prompt)` and step into `OllamaChatModel.call(Prompt)`. Inspect the two messages and the effective options. Watch the request thread wait at the HTTP call; Ollama is doing the generation in another process.

On your laptop, compare a request after unloading the model with an immediate repeat. Do not unload a model on a shared server to run this experiment. The direct Ollama response includes `load_duration`, `prompt_eval_count`, and `eval_count`; the counts describe input and generated tokens, and the duration is in nanoseconds. Inspect the response itself rather than assuming that the entire difference between the two calls is a storage delay.

```bash
ollama stop llama3.2:3b

for attempt in first repeat; do
  printf '\n%s request\n' "$attempt"
  curl --fail-with-body --max-time 60 \
    -H 'Content-Type: application/json' \
    --data '{"model":"llama3.2:3b","messages":[{"role":"user","content":"Summarize: Order 4812 shipped Monday. Tracking stopped updating Tuesday."}],"stream":false,"options":{"num_predict":96}}' \
    http://127.0.0.1:11434/api/chat
done

ollama ps
```

**Key points**
- Spring startup builds the client and the permit counter; inference happens in the model server at request time.
- Loaded weights can be shared across requests, while active sequences still need their own working memory.
- The synchronous return time includes waiting and generation, not just the network trip.

## Operate a Private Model Server

When you move from one machine to separate containers, `localhost` changes meaning. A container has its own network environment. The following override is wrong when the application and Ollama run in different containers: the JVM tries to reach port `11434` in the application container.

```yaml
services:
  app:
    environment:
      OLLAMA_BASE_URL: "http://localhost:11434" # Wrong for a separate Ollama container.
```

Give the application the model server’s name on a shared network instead. Docker Compose provides name resolution between services in the same project network. The lab publishes only the application’s port and binds it to host loopback. Ollama listens inside its container but has no published host port.

```mermaid
flowchart LR
    A["Lab caller"] -->|"Host loopback"| B["Summary app"]
    B -->|"Private service address"| C["Private Ollama"]
    C -->|"Admitted work"| D["Model runner"]
    E["Model volume"] -->|"Load model files"| D
```
1. **Lab caller** connects to **Summary app** through a port bound to host loopback. This is a lab entry point, not an authenticated production ingress.
2. **Summary app** uses the private service address to reach **Private Ollama**. It no longer points its client at its own loopback address.
3. **Private Ollama** dispatches work to the **Model runner** when there is execution capacity.
4. **Model volume** retains model files across container replacement. The **Model runner** loads those files when the model is not already resident in memory.

Here is a `Dockerfile` for the application. Set `JAVA_RUNTIME_IMAGE` to an approved, pinned Java 25 runtime image with `java` on its path.

```dockerfile
ARG JAVA_RUNTIME_IMAGE
FROM ${JAVA_RUNTIME_IMAGE}
WORKDIR /app
COPY target/ticket-summary-0.0.1-SNAPSHOT.jar /app/app.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Use this `compose.yaml`. Set `OLLAMA_IMAGE` to an approved Ollama image reference fixed to a digest, the content identifier Docker uses for an image. The Ollama parallelism and queue values are deliberately small lab settings. They are not capacity estimates.

```yaml
services:
  ollama:
    image: "${OLLAMA_IMAGE:?Set OLLAMA_IMAGE to a pinned Ollama image}"
    environment:
      OLLAMA_HOST: "0.0.0.0:11434"
      OLLAMA_NUM_PARALLEL: "1"
      OLLAMA_MAX_QUEUE: "2"
    volumes:
      - "ollama-models:/root/.ollama"
  app:
    image: "${APP_IMAGE:?Set APP_IMAGE to the built application image}"
    environment:
      APP_BIND_ADDRESS: "0.0.0.0"
      OLLAMA_BASE_URL: "http://ollama:11434" # Resolve the Ollama service on this network.
    ports:
      - "127.0.0.1:8080:8080"
volumes:
  ollama-models:
```

Stop the host copy of the Spring app before binding the same port through Compose. Run the pull only after `ollama list` can reach the server inside the Ollama container. That check shows that the server responds; the pull stages the model; a real summary request verifies that the application can use it.

```bash
mvn package
docker build --build-arg "JAVA_RUNTIME_IMAGE=${JAVA_RUNTIME_IMAGE:?Set a Java 25 runtime image}" \
  -t ticket-summary:local .
export APP_IMAGE=ticket-summary:local

docker compose up -d ollama
docker compose exec ollama ollama list
# Proceed once the list command succeeds.
docker compose exec ollama ollama pull llama3.2:3b
docker compose up -d app
```

The Java slot count limits one application instance, not the fleet. Two instances with one slot each can send two concurrent calls to the same Ollama server. A third caller might be a release check or a different service. Budget total traffic at the point where those callers converge. Otherwise increasing Java replicas can increase the model queue without adding any execution capacity.

Keep both queues and time spent waiting bounded. A large queue can turn a quick rejection into a late rejection: the caller waits until its deadline, while the inference server may start work for a caller that has already left. Under overload, do not automatically retry a timeout or busy response. First establish whether the original work can still be running and whether the caller has enough time for another attempt.

For a shared deployment, restrict which workloads can reach Ollama and put authenticated access at the service boundary. Not publishing a Docker port does not authenticate other containers. Keep routine logs free of tickets and generated text; use request timing, error outcomes, and the approved model identifier to investigate incidents without copying customer content into the logging system.

**Key points**
- Use loopback for processes that share a network environment, not for neighboring containers.
- Count all callers against shared inference capacity, not just permits in one JVM.
- A private address and a persistent volume solve connectivity and storage problems, not access control or readiness.

## What Self-Hosting Is NOT

```mermaid
flowchart TD
    A["Self-hosting"]
    A --> B["Data handling still matters"]
    A --> C["Model behavior still changes"]
    A --> D["Cost still needs measuring"]
```
1. **Self-hosting** gives you control of where inference runs. It does not answer the three questions that follow.
2. **Data handling still matters** because ticket text can leave the runtime through application logs, diagnostics, or an operator’s export.
3. **Model behavior still changes** because accepting the same request shape does not make two models produce the same kind of summary.
4. **Cost still needs measuring** because the team pays for capacity and operations even when no tickets are arriving.

### A Privacy Policy

Keeping ticket text on a private network removes one path to a third party. It does not tell you who can read a log, which records are retained, or whether operators can copy data off the machine. Decide those controls before using real tickets. The lab’s download step also requires approved access to fetch artifacts; a deployment that must stay disconnected needs those artifacts staged in advance.

### A Drop-In Model Swap

`ChatModel` keeps the calling code stable. It does not make two models equally reliable at preserving order numbers, recognizing negation, or following a two-sentence limit. For example, test a ticket that says, “Order 4812 has not been delivered; order 4813 was delivered.” A fluent draft that switches the two orders is unusable. Run the same approved examples against the candidate before promoting it, even when no Java code changes.

### A Guarantee of Lower Cost

A self-hosted machine can sit idle all night and still cost money. If traffic arrives in bursts, a managed service can be cheaper than reserving machines for the peak. If you already have suitable capacity and a steady workload, the comparison may go the other way. Compare cost per usable summary at the latency your callers need, including hardware, power or rental, and operator time. An answer the support team must rewrite is not a useful unit of throughput.

**Key points**
- Hosting location does not replace data retention and access rules.
- A stable Java interface gives you code portability, not behavioral equivalence.
- Compare the cost of useful results, not just the price of a request.

## Putting It All Together

Treat the runtime image, model artifact, and settings as one release. A tag is the name clients request, not sufficient evidence that two deployments serve identical weights. Record the exact approved model artifact you staged, the runtime image digest, the input and output limits, and the measured concurrency setting. Keep the previous combination available. If you cannot restore both the runtime and the weights, changing the model name back in `application.yml` is not a rollback plan.

```mermaid
flowchart TD
    A["Stage candidate"] --> B["Warm-up probe"]
    B -->|"Usable output"| C["Small traffic trial"]
    B -->|"Failed probe"| E["Keep previous release"]
    C -->|"Meets criteria"| D["Promote candidate"]
    C -->|"Misses criteria"| E
```
1. **Stage candidate** installs the approved runtime and model on the candidate server without replacing the route serving users.
2. A **Warm-up probe** sends a representative synthetic ticket through the actual Spring endpoint to confirm that the model exists, can load, and returns usable text. A failed probe means **Keep previous release**.
3. **Small traffic trial** sends a limited share of allowed requests to the warmed candidate and compares it with the known release. Test for both acceptable drafts and acceptable waiting time under concurrent traffic.
4. **Promote candidate** routes normal traffic only after the criteria pass. If they do not, **Keep previous release** leaves or restores traffic on the already approved runtime and model.

Test overload on the lab instance before doing the traffic trial. Once a single request succeeds, send four at roughly the same time. `503` means the Java instance declined work because its slot was occupied. You may see fewer rejections than requests: admission depends on whether the calls actually overlap. If the calls all time out, debug the server and the cold path before increasing the slot count.

```bash
for attempt in 1 2 3 4; do
  curl --silent --show-error --max-time 25 --output /dev/null \
    --write-out "request=${attempt} status=%{http_code} total=%{time_total}s\n" \
    -H 'Content-Type: application/json' \
    --data '{"ticket":"Order 4812 shipped Monday. No tracking scan has appeared since Tuesday."}' \
    http://127.0.0.1:8080/tickets/summary &
done
wait
```

Run the release trial with both short and long tickets. A server that comfortably summarizes short tickets can still fall behind if several long inputs arrive together. Watch response times, refusals, timeouts, and whether the drafts preserve facts. If summaries are optional, preserve the normal ticket workflow when inference is unavailable: keep the original ticket and report that no draft was produced. The support team should still be able to work when the model server cannot.

**Key points**
- Release the runtime, model artifact, and inference settings as one tested combination.
- Probe with a real generation request before shifting traffic.
- Make bounded failure part of the design: optional summaries must not block ticket work.
