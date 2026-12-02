# Local Models with Ollama

Your warehouse team wants a short handoff note at the end of each shift. Given “Scanner 4 lost Wi-Fi at 14:10. Reconnected at 14:18. No packages missed,” the application should produce one sentence that the next shift can scan quickly.

The first prototype sends those notes to a hosted model. The team asks whether you can keep the notes on a machine it controls. You want to change where the model runs without rewriting the Spring controller or asking developers to learn a new programming language.

You start Ollama on your laptop, download a model, and try the same note at the command line. Then you point Spring AI at Ollama’s HTTP address. The Java application still sends a request to another process, but both processes now run on your laptop.

The first request takes longer than the next. Then several teammates try the demo at once, and response times rise again. The hosted service used to manage the memory, compute, and waiting requests. Now you need to understand those limits yourself.

**Ollama is a service that downloads and runs language models on a machine you control and exposes their text generation through an HTTP API.**

## From a Model Name to a Running Service

A language model is a program with learned numeric parameters, called *weights*, that it uses to predict text. Downloading those weights does not make the model ready to answer. A separate operation, *inference*, uses the weights to generate a response to an input. Ollama manages the downloaded files and runs inference when a client asks for it.

Keep three operations separate. `ollama serve` starts the service. `ollama pull` asks that service to download a named model and store its files on disk. `ollama run` opens an interactive conversation with a model through the service. None of these commands starts your Spring Boot application.

```mermaid
flowchart LR
    A["ollama serve"] --> B["Ollama service"]
    C["ollama pull"] --> B
    B --> D["Model files on disk"]
    E["ollama run"] --> B
    F["Spring Boot application"] --> B
    B --> G["Model runner"]
    D --> G
```
1. `ollama serve` starts the `Ollama service`, which listens for HTTP requests.
2. `ollama pull` asks the `Ollama service` to fetch a model. The service saves the downloaded data as `Model files on disk`.
3. `ollama run` sends interactive chat requests to the same `Ollama service`, so you can check generation without Spring Boot.
4. The `Spring Boot application` also sends requests to the `Ollama service`. It does not open the model files or launch the command-line chat program.
5. The `Ollama service` starts or reuses a `Model runner`, the process that performs inference. The runner uses the `Model files on disk` to make the weights available to the inference engine.

### Start the service and test the model

Install Ollama for your operating system. If the desktop app or a system service already runs Ollama, leave it running and skip the first command. Starting a second server on the same address and port fails because the first server already owns the socket.

Otherwise, start the server in one terminal and leave it open:

```bash
ollama serve
```

In another terminal, download the model and try it:

```bash
ollama pull llama3.2:3b
ollama list
ollama run llama3.2:3b
```

At the chat prompt, enter `Summarize in one sentence: Scanner 4 lost Wi-Fi at 14:10. Reconnected at 14:18. No packages missed.` Use `/bye` to leave the chat. That closes the interactive client, not the server. A later request can still reach the server, and the model may remain loaded for reuse.

The name `llama3.2:3b` identifies the model variant used throughout the lesson. `3b` refers to roughly three billion parameters, not three gigabytes of memory. A *tag* is the part after the colon. Use the same tag when you pull, run, and configure the model. An explicit tag avoids accidentally selecting a default variant, but it is not an immutable identifier. For a repeatable rollout, record the model ID reported by `ollama list` as well.

Use `pull` explicitly for setup even though `run` can pull a missing model. That separates download failures from inference failures and keeps model downloads out of a user’s request. The download needs network access to the model registry; once the model is available, ordinary inference for this local model does not require contacting that registry.

**Key points**
- `serve` starts the service, `pull` downloads files, and `run` tests inference.
- A model on disk is not necessarily loaded into memory.
- The CLI and Spring AI are separate clients of the same service.

## Connect Spring Boot to Ollama

A starter is a Maven dependency that brings in the library and the configuration needed for a particular integration. For this lesson, the Spring AI Ollama starter creates an `OllamaChatModel` from application properties. That implementation of Spring AI’s `ChatModel` interface turns a chat request into an Ollama HTTP request. `ChatClient` gives application code a fluent way to construct that request and extract generated text.

The project uses Spring Boot’s MVC starter for an HTTP endpoint. Maven imports the Spring AI bill of materials, or BOM, to select consistent versions of the Spring AI artifacts. The BOM manages versions; the Ollama starter selects the provider.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>shift-notes</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
        <spring-ai.version>2.1.0</spring-ai.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>${spring-ai.version}</version>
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

Put the provider address and chat defaults in `src/main/resources/application.yml`. The *base URL* is the server address before an endpoint path. Do not add `/api/chat` to it; Spring AI appends the path for the operation it calls.

```yaml
spring:
  application:
    name: shift-notes
  ai:
    model:
      chat: ollama
    ollama:
      base-url: http://localhost:11434
      chat:
        options:
          model: "llama3.2:3b"
          temperature: 0.2
          num-predict: 96
```

`temperature` controls how much variation the model can introduce when choosing its next token. A *token* is a unit of text the model processes, often part of a word. A low temperature suits this task because you want a plain summary rather than five inventive rewrites. It does not guarantee the same response on every request. `num-predict` caps the number of tokens Ollama generates; it does not limit the size of the input or promise that a complete sentence fits in the output.

```mermaid
flowchart LR
    A["application.yml"] --> B["OllamaChatModel"]
    C["ShiftNoteController"] --> D["ChatClient"]
    D --> B
    B --> E["Ollama service"]
```
1. Spring Boot reads `application.yml` and uses the provider address and chat defaults to configure `OllamaChatModel`.
2. `ShiftNoteController` constructs a `ChatClient` from the injected builder and uses it for each summary request.
3. `ChatClient` passes the constructed prompt to `OllamaChatModel`, keeping provider-specific request formatting out of the controller.
4. `OllamaChatModel` calls the `Ollama service` over HTTP. Ollama generates the text and returns it to the Java application.

Put the two Java files under `src/main/java/com/example/shiftnotes/`. The first is the entry point, `ShiftNotesApplication.java`. Spring Boot discovers the controller because it is in the same package.

```java
package com.example.shiftnotes;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShiftNotesApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(ShiftNotesApplication.class, arguments);
    }
}
```

The second file, `ShiftNoteController.java`, gives the model two messages. The *system message* gives the task and its rules; the *user message* contains the note to summarize. Keeping them separate preserves those roles in the provider request. It does not guarantee that the model will follow the rules.

```java
package com.example.shiftnotes;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class ShiftNoteController {

    private static final int MAX_NOTE_LENGTH = 2_000;

    private final ChatClient chatClient;

    public ShiftNoteController(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    @PostMapping("/shift-notes/summary")
    public Summary summarize(@RequestBody Note request) {
        String note = request.note();
        if (note == null || note.isBlank() || note.length() > MAX_NOTE_LENGTH) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "Supply a nonblank note of at most 2,000 UTF-16 code units");
        }

        String summary = chatClient.prompt()
                .system("""
                        Summarize the supplied warehouse shift note in one sentence.
                        Preserve important facts and do not invent details.
                        Return only the summary.
                        """)
                .user(note)
                .call()
                .content();

        if (summary == null || summary.isBlank()) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                    "The model returned no summary");
        }
        return new Summary(summary);
    }

    public record Note(String note) {}

    public record Summary(String summary) {}
}
```

The controller rejects blank or oversized notes before sending them to Ollama. This limit is measured by Java’s `String.length()`, not by the model’s tokenizer, and is checked after the HTTP body has been read and decoded. If you expose this endpoint beyond a demo, also set a request-body limit before decoding. Check the generated note for factual errors rather than treating a nonblank response as proof of correctness.

**Key points**
- Import the Spring AI BOM and add `spring-ai-starter-model-ollama`.
- Give Spring AI the service base URL and the exact model tag you downloaded.
- Keep the model call behind `ChatClient`; keep user input and task instructions in separate messages.

## Under the Hood

The Java process and the Ollama process have different lifecycles. At startup, Boot binds the configured properties and wires Spring AI’s `OllamaApi`, `OllamaChatModel`, and `ChatClient.Builder`. `OllamaApi` is the Java adapter for Ollama’s HTTP endpoints. The controller then builds its `ChatClient`. These objects hold configuration and client infrastructure, not the weights. With the setup shown here, building the Spring beans does not pull the model or run inference. A successful Boot startup therefore does not prove that Ollama is reachable or that the tag exists.

At request time, Spring MVC decodes the JSON body into `Note` and calls `ShiftNoteController.summarize`. The following sequence covers the synchronous path, which returns a complete response rather than exposing partial text as it arrives.

```mermaid
sequenceDiagram
    participant C as Controller
    participant J as ChatClient
    participant M as OllamaChatModel
    participant A as OllamaApi
    participant O as Ollama
    C->>J: Request summary text
    J->>M: Call with Prompt
    M->>A: Send chat request
    A->>O: POST /api/chat
    O-->>A: Return completed JSON
    A-->>M: Return chat response
    M-->>J: Return ChatResponse
    J-->>C: Return text content
```
1. `Controller` supplies the system and user messages to `ChatClient` and requests the response content. The fluent `call()` selects the synchronous path; `content()` is the terminal operation that obtains the result.
2. `ChatClient` passes a `Prompt` to `OllamaChatModel`. A `Prompt` carries the ordered messages and any request-specific model options.
3. `OllamaChatModel` combines the configured defaults with any request options and hands a provider-shaped chat request to `OllamaApi`.
4. `OllamaApi` uses Spring’s synchronous `RestClient` to post JSON to `Ollama` at `/api/chat`. The request includes the model name, messages, and options, and disables streaming for this call.
5. `Ollama` finds or loads the runner, performs inference, and returns one completed JSON response to `OllamaApi`.
6. `OllamaApi` decodes the provider’s JSON and hands the resulting chat response to `OllamaChatModel`.
7. `OllamaChatModel` maps the provider response to a Spring AI `ChatResponse`, which carries generated assistant content and response metadata, and returns it to `ChatClient`.
8. `ChatClient` extracts the assistant text and returns it to `Controller`. The controller wraps it in `Summary`; Spring MVC writes that record as JSON to the original caller.

### What the model runner does

Ollama resolves the model name against its local model store. If the runner is not already loaded, Ollama has to prepare it and make the weights available on the CPU, a supported accelerator, or a combination of the two. This work can make a *cold request*, the first request after the model is unloaded, slower than a request that reuses an already loaded runner. Having the model files on a fast disk helps with loading, but it does not eliminate the compute needed for inference.

The Ollama HTTP server uses the model’s chat template to format the role-tagged messages before submitting the prompt to the runner. Tokenization converts that formatted prompt into model input tokens. Then it processes the input tokens in a phase called *prefill*. During prefill, it builds internal attention state so the model can use information from earlier tokens while generating later ones. A common representation of that state is the *key-value cache*, a set of tensors that stores attention keys and values for tokens the model has already processed. It is not a cache of completed summaries.

Prefill produces the scores used to select the first output token. If generation continues, each *decode* step processes the previously selected token, updates the attention state, and computes scores for the next token. Later tokens depend on earlier ones. This is why the number of generated tokens affects latency even when the weights are already loaded. The request finishes when generation reaches a stopping condition or the configured output cap. Setting a small cap saves work, but it can leave a summary unfinished.

Meanwhile, the Java request thread waits for the HTTP response. It is not computing model tokens, and its thread stack does not contain the model weights. On the other side of the socket, the Ollama runner schedules work on the CPU or accelerator. A Java thread can wait cheaply if the application uses virtual threads, but that does not create more runner memory or increase the rate at which the model produces tokens.

### See It Yourself

Call Ollama directly to separate provider behavior from Spring configuration. The request below mirrors the important parts of the controller call. It returns the provider’s full response instead of extracting only the assistant text.

```bash
curl --silent --show-error --fail-with-body \
  http://localhost:11434/api/chat \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "llama3.2:3b",
    "stream": false,
    "messages": [
      {"role": "system", "content": "Summarize the shift note in one sentence."},
      {"role": "user", "content": "Scanner 4 lost Wi-Fi at 14:10. Reconnected at 14:18. No packages missed."}
    ],
    "options": {"temperature": 0.2, "num_predict": 96}
  }'
```

Ollama reports `load_duration`, `prompt_eval_duration`, and `eval_duration` in nanoseconds. Use `prompt_eval_duration` and `eval_duration` to compare input processing and output generation. Treat `load_duration` as time spent getting the runner ready for the request, which can include waiting for a runner as well as loading the model. Look at `prompt_eval_count` and `eval_count` for token counts. Run the request twice and use `ollama ps` to see whether the model remains loaded. Compare the measured phases rather than expecting a fixed warmup gap. To trace the Java side, put breakpoints in `OllamaChatModel.call` and `OllamaApi.chat`, then call the Spring endpoint.

**Key points**
- Boot builds client objects at startup; Ollama loads weights when it needs a runner.
- `ChatClient` delegates to `OllamaChatModel`, which sends the HTTP request through `OllamaApi`.
- Loading, prefill, and decoding are different costs; measure them separately.
- A synchronous call holds the request thread until it receives a response or fails.

## Plan for Hardware and Load

A model file fitting on disk tells you very little about serving capacity. The runner needs memory for weights, attention state, and temporary working data. A discrete GPU typically has dedicated memory, commonly called *VRAM*. On a unified-memory system, the CPU and GPU share physical memory. When a model or its runtime state cannot fit on the accelerator, execution can fall back to CPU work or use both devices, depending on the machine and configuration. A slower request in that case is not necessarily a networking problem.

*Quantization* stores weights at lower numeric precision so they use less memory. For intuition, three billion weights at four bits each take about 1.5 GB for the raw packed weights alone. That arithmetic is not a memory recommendation: the actual format can include metadata and tensors at different precisions, and inference adds memory on top. Quantization can also affect answer quality. Decide with examples of the notes your team writes, not just with a model-size label.

The *context window* is the amount of token history the model can use for a generation, including the prompt and the generated continuation. A longer window can increase memory requirements; more active sequences also need more attention state. Four concurrent requests do not necessarily need four separate copies of the same weights, but they are not the memory equivalent of one request. Before raising concurrency, test realistic note lengths and observe what fits under sustained load.

```mermaid
flowchart TD
    A["Incoming summary request"] --> B{"App slot available?"}
    B -->|Yes| C["Call Ollama"]
    B -->|No| D["Return 503"]
    C --> E["Generate or fail"]
    E --> F["Release app slot"]
```
1. Each `Incoming summary request` reaches the application’s `App slot available?` check before any provider call.
2. If the answer is yes, the application takes a slot and proceeds to `Call Ollama`. The slot represents one in-flight model call in this JVM.
3. If the answer is no, the application chooses `Return 503` instead of sending another request that may wait behind work already in progress.
4. After `Call Ollama`, the `Generate or fail` stage ends with a response or an error, such as an unavailable server or an expired HTTP deadline.
5. Both outcomes reach `Release app slot`. Releasing on failure matters: otherwise an Ollama outage can permanently reduce the application’s available capacity.

### Bound the work before it reaches Ollama

An Ollama runner can process or queue requests according to its own capacity. That queue is not an application latency budget. If you accept requests faster than the machine can serve them, users spend more time waiting, and retries can add another copy of work that is still in progress. This minimal Spring service shows the main difference: the wrong version allows every caller to enter; the bounded version rejects excess calls immediately.

```java
package com.example.shiftnotes;

import java.util.concurrent.Semaphore;
import java.util.function.Supplier;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class SummaryAdmission {

    private final Semaphore slots = new Semaphore(1);

    public String unbounded(Supplier<String> inference) {
        return inference.get(); // Wrong: every caller starts a provider call.
    }

    public String bounded(Supplier<String> inference) {
        if (!slots.tryAcquire()) { // Right: reject before opening a provider call.
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "Summary service is busy");
        }

        try {
            return inference.get();
        } finally {
            slots.release();
        }
    }
}
```

To use the guard, add `SummaryAdmission` to the controller’s constructor and wrap the expression from `chatClient.prompt()` through `content()` in `admission.bounded(() -> ...)`. Start with one concurrent call for a small shared demo, then measure before increasing it. The semaphore limits one JVM, not the whole installation. If three application instances share one Ollama host, a one-slot limit in each still allows three concurrent calls to that host.

Give the HTTP client a connection timeout and a response deadline appropriate for the endpoint. The connection timeout limits how long it waits to establish a connection; the response deadline limits how long the application will wait for the requested work to finish. When a caller stops waiting, do not assume the runner has stopped computing. Bound retries and do not retry a busy response immediately. If the workflow can wait minutes rather than seconds, a bounded background job with a status endpoint may be a better fit than holding the user’s HTTP request open.

Measure *tail latency*, the experience of the slowest portion of requests, alongside rejection rates, memory use, and output-token counts. Include both cold and warm calls. A successful single-user demo does not show you what happens when requests arrive together, when the model has been unloaded, or when other processes compete for the same memory.

**Key points**
- Budget for weights, runtime working memory, and attention state, not just download size.
- Limit input and generated output independently; they affect different parts of inference.
- Reject excess work early and release capacity on both success and failure.
- A per-JVM concurrency limit is not a fleet-wide limit.

## What Ollama Is NOT

```mermaid
flowchart LR
    A["Spring app"] --> B["Configured HTTP address"]
    B --> C["Ollama host"]
    C --> D["Generated text"]
    A --> E["App logs"]
```
1. The `Spring app` sends notes to the `Configured HTTP address`. That address is resolved and reached from the application’s own network environment.
2. The `Configured HTTP address` leads to the `Ollama host`, which may or may not be the machine running Java.
3. The `Ollama host` returns `Generated text`, not a verified record of what happened in the warehouse.
4. The `Spring app` can independently write to `App logs`. If you configure it to log prompts or bodies, local inference does not stop those copies from being created or exported.

### Not part of the Java process

`localhost` means the loopback address of the environment making the call. Use `localhost` when Spring and Ollama share a network namespace and Ollama accepts connections on that namespace’s loopback address. If Spring runs in a container, `localhost` normally points back to that container, not to your laptop and not to a separate Ollama container.

For example, in a Compose deployment where the Spring and Ollama containers share a network and the Ollama service is named `ollama`, these are two alternative settings in the Spring container’s environment:

```bash
export SPRING_AI_OLLAMA_BASE_URL=http://localhost:11434 # Wrong for separate containers.
export SPRING_AI_OLLAMA_BASE_URL=http://ollama:11434    # Right on the shared network.
```

Set only the second value in that deployment. The Ollama listener must be reachable on the shared network; a service name alone does not make a loopback-only listener reachable. Do not solve that problem by publishing the Ollama port to the public internet. Connect the services on a private network and expose only the application endpoint your users need.

### Not a privacy boundary by itself

Running this model on your own hardware can remove a hosted inference provider from the path of a note. It does not remove the note from application logs, tracing systems, error reports, or network traffic between hosts. Keep request and response bodies out of routine logs. If the call crosses machines, set access controls and protect the transport as you would for any internal service that receives sensitive data. Do not assume the Ollama API provides the authentication or authorization policy your application needs.

### Not a factual decision maker

The model returns text it predicts will fit the request. It can drop “No packages missed” or incorrectly change `14:18` to `14:19`. A lower temperature and a clear instruction do not certify a fact. If the warehouse already stores downtime and package counts in structured fields and needs exact wording, format those values in Java. Use the model when the source is free-form and a person can check the result before acting on it.

**Key points**
- A local model still runs in a separate service that your application must reach.
- Model location, network access, and data retention are separate decisions.
- Generated summaries are drafts; use deterministic code for facts you already have in structured form.

## Putting It All Together

Bring up the demo in the order you would diagnose it. Start Ollama, pull the exact tag, and confirm inference with `ollama run` or the direct HTTP request. Start Spring only after those checks pass. This order gives you a working provider call to compare with the application call if something fails.

```mermaid
flowchart TD
    A["Start Ollama and pull model"] --> B["Call Ollama directly"]
    B --> C{"Direct call works?"}
    C -->|No| D["Check Ollama and model"]
    C -->|Yes| E["Start Spring and call its endpoint"]
    E --> F{"Spring call works?"}
    F -->|No| G["Check app settings and retest Ollama from Spring's network"]
    F -->|Yes| H["Measure under load"]
```
1. `Start Ollama and pull model` makes the service available and stores the files for the exact tag you configured.
2. `Call Ollama directly` checks whether the service can generate a response without involving any Spring code.
3. If the direct call fails, `Check Ollama and model`: confirm the service is listening, the model appears in `ollama list`, and the runner can load it.
4. If the direct call works, `Start Spring and call its endpoint` with the same kind of note.
5. If the Spring call fails, check the JSON body, effective base URL, and selected model. Repeat the direct probe from Spring’s network environment: a successful earlier probe does not rule out a reachability problem or a later Ollama failure.
6. If the Spring call works, `Measure under load`. Check output quality and timing with realistic notes before opening access to a team.

Run Spring Boot from the Maven project directory:

```bash
mvn spring-boot:run
```

In another terminal, ask for a summary:

```bash
curl --silent --show-error --fail-with-body \
  http://localhost:8080/shift-notes/summary \
  -H 'Content-Type: application/json' \
  -d '{"note":"Scanner 4 lost Wi-Fi at 14:10. Reconnected at 14:18. No packages missed."}'
```

Expect a JSON object with a `summary` field, not a particular string. Verify that the response preserves the scanner number, the outage interval, and the fact that no packages were missed. Send a blank note and verify that the application returns HTTP `400` without needing the model. Once you wire in the admission guard, try overlapping requests and verify that a request arriving while the single slot is occupied can receive `503` instead of opening a second inference call.

Choose your deployment target after those checks. A laptop is enough to learn the integration. A shared internal host is useful only if it can meet the team’s latency and quality requirements without consuming resources needed elsewhere. If suitable hardware, access controls, or someone to operate the service are missing, local inference may cost more than the hosted option it replaces.

**Key points**
- Prove Ollama works directly before debugging Spring AI.
- Verify facts, bad input, and overload behavior separately from the successful response.
- Choose a model and host based on measured quality, memory use, and latency under expected traffic.
