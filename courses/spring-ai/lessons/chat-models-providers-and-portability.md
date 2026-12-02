# Chat Models, Providers and Portability

At 9 a.m., a support engineer tries a new feature that turns a customer’s delivery note into a short subject line. The Java service sends the note to a hosted text-generation API. It works, but the next developer cannot run the feature without a hosted account and an API key.

The team adds a local model for development. Now the service has two copies of the same feature. One builds an OpenAI request; the other builds an Ollama request. When the support team changes the subject-line instructions, a developer updates one copy and forgets the other.

The team moves those instructions into one Java service. The service calls Spring AI’s `ChatModel`, an interface for sending messages and receiving a generated reply. Configuration selects the implementation: OpenAI in the hosted environment, Ollama on a developer’s laptop. A provider is the service that accepts the request. A model is the particular text generator selected through that service.

The same Java code now runs in both environments. The same sentences do not necessarily come back. The local model sometimes prefixes its answer with `Subject:`, while the hosted model usually returns just the line. The team keeps one implementation but checks the output of each model against the same acceptance rules.

**Chat model portability is the ability to switch the provider and model behind a shared application interface while keeping the application’s task and acceptance rules in place.**

## Decide What Must Stay the Same

The support team needs a subject line that a human can scan. The application promises one nonblank line of at most 72 Unicode code points, with no `Subject:` prefix. A code point is a Unicode text unit; it is not necessarily a whole visible character. This limit is an application rule, not a claim about how wide the line will look on screen.

Separate that rule from the instruction sent to the model. The instruction says what you want. The rule decides whether you will use what came back. A model may follow the instruction on one call and ignore part of it on the next. Treat the reply as a candidate, not as a value you have already accepted.

```mermaid
flowchart LR
    A["Delivery note"] --> B["Subject service"]
    B -->|Prompt| C["ChatModel"]
    C -->|Hosted configuration| D["OpenAI"]
    C -->|Local configuration| E["Ollama"]
    D -.->|Provider response| C
    E -.->|Provider response| C
    C -.->|ChatResponse| B
    B -->|First result's text, if present| F["Subject rules"]
```
1. The `Delivery note` enters the `Subject service`, which owns the task of turning it into a single subject line.
2. The `Subject service` passes the same task to `ChatModel`, so the wording does not live in either provider integration.
3. With `Hosted configuration`, the selected `ChatModel` implementation sends the request to `OpenAI`; with `Local configuration`, it sends the request to `Ollama`. These are alternatives, not two calls for one note.
4. The selected implementation maps the provider reply to a `ChatResponse`. The `Subject service` checks for a result and passes its text to the same `Subject rules` regardless of provider.

The shared interface removes duplication in request construction. It also gives you one place to test the task. It does not remove differences in wording, latency, model limits, or what happens when the provider cannot answer. Those differences matter to the person waiting for the subject line, even though they are not visible in the Java method signature.

Keep the common part small. Sending text messages and reading a text reply is a good fit. If your feature depends on a provider-specific capability, give that capability a name in your application and make the dependency explicit. Do not hide a hard requirement behind an option that your second provider might ignore or reject.

**Key points**
- Share the task and its acceptance rules, not assumptions about the model’s behavior.
- A provider serves requests; a model generates replies.
- Use the common interface where the feature actually has common requirements.

## Wire One Service to Two Providers

Use a Maven project with Spring Boot `4.2.0` as the parent and Java `25`. Add the Spring AI bill of materials, or BOM. A BOM supplies dependency versions; it does not install the dependencies. Merge these elements into the existing `pom.xml`, retaining your other dependencies and build settings.

```xml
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
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-model-openai</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-model-ollama</artifactId>
    </dependency>
</dependencies>
```

A starter brings in the provider integration and its Spring Boot setup. Having both starters in the project lets one build run in either environment. It does not mean that every request should be sent to both providers. Make the choice at startup with a Spring profile, a named group of configuration that you activate for an environment.

Put the following in `src/main/resources/application.yml`. The first document disables model types this chat-only example does not use. The other two documents apply only to their named profiles. The property `spring.ai.model.chat` selects the chat provider to auto-configure. The provider’s `options.model` value selects the model to ask that provider to use.

```yaml
spring:
  ai:
    model:
      embedding: none
      image: none
      audio:
        speech: none
        transcription: none
      moderation: none

---
spring:
  config:
    activate:
      on-profile: hosted
  ai:
    model:
      chat: openai
    openai:
      api-key: "${OPENAI_API_KEY}"
      chat:
        options:
          model: "${OPENAI_CHAT_MODEL}"

---
spring:
  config:
    activate:
      on-profile: local
  ai:
    model:
      chat: ollama
    ollama:
      base-url: "${OLLAMA_BASE_URL:http://localhost:11434}"
      chat:
        options:
          model: "${OLLAMA_CHAT_MODEL}"
```

Set `SPRING_PROFILES_ACTIVE` to exactly one of `hosted` and `local` for these runs. In the hosted environment, supply `OPENAI_API_KEY` through your deployment’s secret configuration and set `OPENAI_CHAT_MODEL` to a model available to that account. For local development, start Ollama and set `OLLAMA_CHAT_MODEL` to a model already installed there. Setting the name tells Spring AI what to request; it does not prove that the model is present. If neither profile is active, this file does not select a provider. Do not assume that means chat is disabled: starters also have default configuration behavior.

```mermaid
flowchart TD
    A["Active profile"] -->|hosted| B["OpenAI settings"]
    A -->|local| C["Ollama settings"]
    B --> D["OpenAiChatModel"]
    C --> E["OllamaChatModel"]
    D --> F["SubjectLineService"]
    E --> F
```
1. The `Active profile` determines which document from `application.yml` contributes the provider and model settings.
2. The `hosted` profile supplies `OpenAI settings`, which are used to create the `OpenAiChatModel` and configure access to the hosted API.
3. The `local` profile supplies `Ollama settings`, which are used to create the `OllamaChatModel` and configure access to the local server.
4. The selected `OpenAiChatModel` or `OllamaChatModel` is injected into `SubjectLineService` as a `ChatModel`. The service itself does not read the profile.

A Spring bean is an object created or managed by the application context. Place this service under the package scanned by your Spring Boot application so Spring can create it as a bean. The constructor declares its one dependency. The service uses the `ChatModel` interface directly to make the request and reply visible. If you already use `ChatClient`, the distinction is that `ChatClient` builds and orchestrates calls while `ChatModel` is the interface implemented for each provider.

A `Prompt` bundles the messages for one call. A system message states the task. A user message carries the delivery note to process. These roles help describe intent to the model, but they do not give the system message the force of a Java validation rule.

```java
package com.example.support;

import java.util.List;
import java.util.Objects;

import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.stereotype.Service;

@Service
public final class SubjectLineService {

    private final ChatModel chatModel;

    public SubjectLineService(ChatModel chatModel) {
        this.chatModel = chatModel;
    }

    public String suggest(String deliveryNote) {
        Objects.requireNonNull(deliveryNote, "deliveryNote");
        if (deliveryNote.isBlank()) {
            throw new IllegalArgumentException("Delivery note must not be blank");
        }

        Prompt prompt = new Prompt(List.of(
                new SystemMessage("""
                        Write one support ticket subject line for the delivery note.
                        Use at most 72 Unicode code points.
                        Return only the line, with no Subject: prefix.
                        """),
                new UserMessage(deliveryNote)));

        ChatResponse reply = chatModel.call(prompt);
        if (reply.getResult() == null) {
            throw new IllegalStateException("Chat model returned no result");
        }

        return SubjectRules.requireSubject(reply.getResult().getOutput().getText());
    }
}
```

`ChatResponse` is the shared reply object. Here the service takes the first generated result and reads the text of its assistant message. A reply without a result is a failure for this feature, as is a result without acceptable text. The application can make that decision without inspecting the provider’s original response body.

```java
package com.example.support;

import java.util.regex.Pattern;

final class SubjectRules {

    private static final int MAX_CODE_POINTS = 72;
    private static final String PREFIX = "Subject:";
    private static final Pattern EDGE_WHITESPACE =
            Pattern.compile("(?U)\\A\\s+|(?<!\\s)\\s+\\z");
    private static final Pattern LINE_BREAK = Pattern.compile("\\R");

    private SubjectRules() {
    }

    static String requireSubject(String text) {
        if (text == null) {
            throw new IllegalStateException("Chat model returned no text");
        }

        String subject = EDGE_WHITESPACE.matcher(text).replaceAll("");
        if (subject.isBlank()
                || LINE_BREAK.matcher(subject).find()
                || subject.regionMatches(true, 0, PREFIX, 0, PREFIX.length())
                || subject.codePointCount(0, subject.length()) > MAX_CODE_POINTS) {
            throw new IllegalStateException("Unusable subject line");
        }

        return subject;
    }
}
```

For the note `Parcel marked delivered on Tuesday, but the customer cannot find it`, `Customer unable to locate delivered parcel` is one acceptable answer, not a promised result. The rules check the shape of the text after stripping surrounding whitespace. They do not check whether the subject faithfully describes the note. Keep that distinction in mind when you test a provider switch.

**Key points**
- Use `spring.ai.model.chat` to select the provider and provider-specific settings to select the model.
- Inject `ChatModel` by constructor; keep credentials and model names out of task code.
- Put acceptance rules after the call, where they apply equally to either provider.

## Under the Hood

At startup, Spring Boot loads the configuration for the active profile. The provider starters contribute auto-configuration, which is Spring Boot’s way of registering beans when the required classes and settings are present. With the `hosted` settings, the OpenAI chat configuration supplies an `OpenAiChatModel`; with `local`, the Ollama configuration supplies an `OllamaChatModel`. Both implement `ChatModel`. When Spring builds `SubjectLineService`, it resolves the constructor’s `ChatModel` dependency to the selected bean.

That resolution happens once for the service, not once per note. The field `chatModel` holds the chosen instance. There is no lookup of the active profile inside `suggest`, and this configuration does not implement failover. If an application registers multiple `ChatModel` beans, Spring must resolve each injection point to one candidate. A qualifier or a primary bean can make the choice explicit; Spring can also use a matching constructor parameter name when it is available. If the dependency remains ambiguous, injection fails. Spring cannot infer your routing policy from the task text.

At run time, the same bean handles a new `Prompt` for each call. The message list, returned response, and candidate subject are local to the invocation. That separation matters if several requests call the same service at once: one note is not stored in a field for another invocation to overwrite or reuse.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Service as Subject service
    participant Model as ChatModel
    participant API as Provider API
    participant Rules as Subject rules
    Caller->>Service: suggest with delivery note
    Service->>Model: call with Prompt
    Model->>API: Send provider request
    API-->>Model: Return provider response
    Model-->>Service: Return ChatResponse
    Service->>Rules: Check generated text
    Rules-->>Service: Return accepted subject
    Service-->>Caller: Return subject
```
1. `Caller` invokes `Subject service` with the delivery note. The service rejects blank input before constructing a request.
2. `Subject service` calls `ChatModel` with a `Prompt` containing a `SystemMessage` for the instruction and a `UserMessage` for the note. Their order is part of the request.
3. `ChatModel` is the selected implementation. It maps the prompt and effective options, including the configured model name, into a provider request and sends it to `Provider API`.
4. `Provider API` returns a provider response. This is the payload from the remote OpenAI endpoint or the Ollama server, not a Spring AI `ChatResponse`.
5. `ChatModel` maps the provider response to a `ChatResponse` and returns it to `Subject service`. The shared response exposes generated results so the task code need not parse two provider formats.
6. `Subject service` takes text from the first result’s assistant message and passes it to `Subject rules`. If there is no result, the call fails before that step.
7. `Subject rules` return the accepted subject on the success path shown. If the text fails a rule, they throw instead; no subject is returned.
8. `Subject service` returns the accepted subject to `Caller`. At that point the application has text it is willing to display, not proof that the text is accurate.

The concrete implementation matters at step 3. `OpenAiChatModel` uses the official OpenAI Java SDK, while `OllamaChatModel` uses Spring AI’s `OllamaApi`. The model adapters map the ordered Spring AI messages and effective options to provider-specific request types. Their clients send those requests and decode the replies. The OpenAI request uses the hosted configuration, including credentials; the Ollama request goes to the configured Ollama base URL. The shared interface does not make the providers use the same API or execute the same model.

`ChatModel.call(Prompt)` is synchronous: the caller cannot proceed until it gets a response or an exception. On a Java platform thread, that caller remains occupied while it waits for network I/O. A virtual thread can make waiting cheaper on the JVM, but it does not create more provider capacity, remove network latency, or speed up local model inference. If a hundred calls are waiting, a hundred application operations are still in flight. Changing thread type is not a substitute for deciding how much concurrent work the provider can handle.

The shared reply is also narrower than the complete provider interaction. It is enough for this feature to read a generated result and its text. It does not mean that all diagnostics or failure responses have identical meanings, or that an HTTP or transport error comes back as an empty `ChatResponse`. If the provider call throws, the service does not reach the output rules. Distinguish “the call did not complete” from “the call completed but yielded a bad subject” when you investigate failures.

### See It Yourself

Put a debugger breakpoint on `chatModel.call(prompt)` in `SubjectLineService.suggest`. Start the application with `hosted`, invoke the service, and inspect the concrete type of `chatModel`. Step into the call to see `OpenAiChatModel` construct the provider request. Step back to the next line in `suggest` and inspect the `ChatResponse`. Use a synthetic delivery note so the debugger does not expose a real customer’s data.

Stop the application, activate `local`, and repeat with the same note. This time the same source line calls `OllamaChatModel`. Inspect the `Prompt` before the call in each run: the message roles, order, and text stay the same. Compare the two replies after the call. That is the boundary you own: one request shape in Java, two provider implementations, and one place to accept or reject the result.

**Key points**
- Spring selects and injects the model bean at startup; each call builds new request data.
- The implementation translates both directions between Spring AI types and provider types.
- A synchronous call waits for a reply or an exception before the service can validate anything.

## Make Provider Changes Safe

The first failure you should expect is ordinary: the model returns text, but the text is not usable. This implementation is the wrong way to handle that. It treats the convenience overload of `ChatModel.call`, which accepts a plain string and returns text, as though it guaranteed a valid subject.

```java
package com.example.support;

import org.springframework.ai.chat.model.ChatModel;

public final class UncheckedSubjectLineService {

    private final ChatModel chatModel;

    public UncheckedSubjectLineService(ChatModel chatModel) {
        this.chatModel = chatModel;
    }

    public String suggest(String deliveryNote) {
        // Wrong: generated text goes straight to the caller.
        return chatModel.call("Write a support subject line for:\n" + deliveryNote);
    }
}
```

If the model returns `Subject: Parcel not found` followed by a second line of explanation, the unchecked version forwards both lines. The right place to catch that problem is after generation but before the text reaches the screen. `SubjectLineService` and `SubjectRules` do that together. This check demonstrates the distinction without calling a provider. Add `org.junit.jupiter:junit-jupiter` at test scope if it is not already on the test classpath.

```java
package com.example.support;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class SubjectRulesTest {

    @Test
    void rejectsAnExplanationOnASecondLine() {
        String reply = "Parcel not found\nThis describes the delivery issue.";
        // Right: test the acceptance rule without depending on generated wording.
        assertThrows(IllegalStateException.class, () -> SubjectRules.requireSubject(reply));
    }

    @Test
    void rejectsTheSubjectPrefix() {
        assertThrows(IllegalStateException.class,
                () -> SubjectRules.requireSubject("Subject: Parcel not found"));
    }

    @Test
    void acceptsOneUsableLine() {
        assertEquals("Parcel not found", SubjectRules.requireSubject(" Parcel not found "));
    }
}
```

```mermaid
flowchart TD
    A["ChatModel.call(prompt)"] -->|Throws| B["Call failure"]
    A -->|Returns ChatResponse| G["Service checks for a result"]
    G -->|Result present| C["Subject rules"]
    G -->|No result| H["Unusable reply"]
    C -->|Pass| D["Show suggestion"]
    C -->|Fail| H
    B --> E["Manual entry"]
    H --> E
```
1. If `ChatModel.call(prompt)` throws, classify it as a `Call failure`. A network timeout or an exception raised for an HTTP error can take this path.
2. If the call returns a `ChatResponse`, the service checks for a result. No result is an `Unusable reply`, and the service does not call `Subject rules`.
3. When a result is present, `Subject rules` check its text. Missing or rejected text is also an `Unusable reply`.
4. On `Pass`, `Show suggestion` presents the subject as an editable draft rather than saving it as a fact.
5. The calling feature can record `Call failure` and `Unusable reply` separately and offer `Manual entry` for either outcome.

The example service surfaces failure to its caller; it does not implement a web endpoint or screen. Put the manual-entry behavior in the calling feature. Keep the reason for failure in operational signals, but do not log the raw delivery note or unfiltered provider payload by default. A customer’s name and address may be in the prompt even if neither is needed for the subject.

The unit tests prove the rules run consistently on known text. They say nothing about how often any model produces good text. Before switching environments or moving production to a different model, run the same representative notes through both configurations. Check the automated rules first. Then review whether each subject preserves the main issue, does not invent a cause, and leaves out details the support team does not need. Exact wording is the wrong comparison. `Parcel missing after delivery scan` and `Customer cannot locate delivered parcel` can both pass; `Carrier delivered parcel to wrong address` invents a cause.

Under load, a slow provider can occupy the capacity used to serve the rest of the application. A hosted endpoint can also reject calls when you exceed its allowed request rate. A local server can queue requests when the model runs out of compute capacity. Neither condition is fixed by calling the same interface. Set a time budget that fits the user’s workflow, limit the number of calls in flight, and decide when to stop suggesting subjects and leave the field editable. Retrying every failure can add more work precisely when the provider is least able to do it.

Finally, switching is a data-handling decision. The local setup and hosted setup send the same message content to different destinations. Before enabling a hosted profile for real notes, decide which fields may leave your environment and remove what the task does not need. A change that looks like a deployment setting to Spring can be a change in where customer data is processed.

**Key points**
- Unit-test the application’s rules; test each provider separately for usefulness.
- Handle a failed call and rejected text as distinct outcomes.
- Give optional generation a time budget and a manual path.

## What Chat Model Portability Is NOT

```mermaid
flowchart TD
    A["Shared ChatModel interface"] --> B["Same Java call"]
    B --> C["No guarantee of identical output"]
    B --> D["No guarantee of identical capabilities"]
    B --> E["No automatic failover"]
```
1. The `Shared ChatModel interface` lets the application make the `Same Java call` to a selected implementation.
2. `No guarantee of identical output` means that the same call and prompt do not promise the same wording or quality across models.
3. `No guarantee of identical capabilities` means that a common call signature does not guarantee that both providers can do everything one of them offers.
4. `No automatic failover` means that provider selection alone does not send a failed call to a second destination.

### Not a guarantee of identical output

An interface specifies how your Java code calls the model. It does not specify every word the model must return. Even the same configuration can produce different acceptable answers to the same note. A quality check should ask whether the result satisfies the task, not whether it repeats a previous reply. If the business requires an identical answer every time, consider whether a normal template or rule would be a better implementation.

### Not a guarantee of identical capabilities

The subject service needs a short text reply, so there is a small common contract to aim for. A different feature might require a provider to enforce a particular output schema. That is a requirement you need to verify for the selected provider and model. If another model merely follows a text instruction to produce that shape, it is not necessarily meeting the same requirement. Avoid watering down a contract just so all providers can be listed as supported.

### Not automatic failover

A profile selects the model bean before the service starts handling requests. If an OpenAI call fails at run time, the service does not look for an Ollama bean and try again. An actual failover policy would decide which failures justify another call, how much time remains, and whether the alternate provider is allowed to process the note. For an optional subject suggestion, manual entry may be cheaper, faster, and easier to explain than operating a second service just for failures.

**Key points**
- Portability changes the implementation without promising the same generated text.
- A required capability must be verified, not inferred from a shared type.
- Provider switching at startup is not failover at run time.

## Putting It All Together

Start with the support engineer’s task: a short, useful subject that a person can review. Put the task wording in `SubjectLineService`, the text checks in `SubjectRules`, and the provider selection in `application.yml`. The same build can then run with either profile. A proposed switch changes deployment configuration, not the subject-writing code.

```mermaid
flowchart LR
    A["Representative notes"] --> B["Hosted run"]
    A --> C["Local run"]
    B --> D["Shared acceptance review"]
    C --> D
    D --> E["Deployment decision"]
```
1. `Representative notes` include normal deliveries, missing parcels, and ambiguous reports. Use the same safe test set on both paths so any differences are easier to attribute.
2. The `Hosted run` starts the application with `hosted` and records how the configured OpenAI model handles the cases.
3. The `Local run` uses the unchanged application with `local` and records how the configured Ollama model handles those same cases.
4. Results from both runs enter `Shared acceptance review`. Check line shape with the same Java rules. Review meaning, waiting time, and failure behavior against what the support team can accept.
5. The `Deployment decision` uses that evidence to accept the provider for an environment or keep the current setup. A successful application startup shows that Spring could create the selected adapter. It does not by itself prove that the provider is reachable, that it accepts the credentials, or that the requested model is available.

Run `mvn test` first to verify the model-independent text rules. Then run the application once under each profile and send it the same notes through the code that calls `suggest`. Start with a clear case, such as a parcel marked delivered but not found. Include an ambiguous case with no stated cause. Finally, make a development provider unavailable and verify that callers can still complete the ticket through manual entry. That last check tells you whether generation is genuinely optional in the workflow.

You have a useful abstraction when adopting a second provider does not force you to rewrite the feature, and you have a safe switch when you know what changed despite that shared code. The interface lets you make the change in one place. The acceptance rules and the two runs tell you whether you should make it.

**Key points**
- Keep task code and acceptance rules fixed while comparing provider configurations.
- Compare meaning and failure behavior, not just successful startup or literal wording.
- Keep the core workflow usable when neither provider returns a suggestion.
