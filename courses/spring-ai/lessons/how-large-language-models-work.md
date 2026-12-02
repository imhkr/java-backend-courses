# How Large Language Models Work

The order support team keeps getting the same question: “Where is order A1042?” You send that question to a language model. It writes a friendly reply: “Your order shipped yesterday and should arrive tomorrow.” The reply sounds ready to send. The problem is that your application never looked up the order.

You change one thing. Your Java service reads the order record before making the request. It finds `PACKING` and no estimated delivery date. This time, you ask the model to write a reply from those facts and to say when a date is unavailable. Now it has enough information to write something useful without guessing.

Then a support agent asks, “What about A1043?” You send that sentence in a new request and leave out the second order’s record. You get another confident answer. The earlier lookup did not give the model a lasting connection to your database, and the new request did not contain the information needed to answer it.

These are not three different problems. In each case, the model does the same job: it continues from the input it receives. Once you can trace that job, you can decide what your service must look up, what the model can write, and what your service must verify before anyone sees the result.

**A large language model, or LLM, is a neural network trained on large amounts of text. The text-generating models in this lesson learn to predict the next token—a unit of text—from the tokens that precede it.**

## What the Model Learns

A neural network is a series of mathematical operations with adjustable numbers called *weights*. During *training*, the network makes predictions on examples, measures how far those predictions are from the expected answers, and adjusts its weights to improve. During *inference*, a trained model uses those weights to make predictions for a new request. Ordinary inference does not update the weights.

The training task for a text-generating model can be surprisingly simple. Give it the beginning of a sentence and ask it to predict the next piece of text. If the training text says “The parcel arrived,” then after “The parcel,” the expected continuation is the next piece from that sentence. The model does not need a human to label every example: the text already contains the expected continuation.

A *tokenizer* is the component that converts text into a sequence of integer identifiers called *token IDs*. A token might represent a word, part of a word, punctuation, or whitespace. The tokenizer’s *vocabulary* maps the IDs to the pieces it knows about. `A1042` is one order ID to your application, but it need not be one token to the model. Different tokenizers can split the same string differently.

```mermaid
flowchart LR
    A["Training text"] --> B["Tokenizer"]
    B --> C["Next-token examples"]
    C --> D["Prediction and error"]
    D --> E["Weight update"]
    E -->|"Updated weights for next training step"| D
```
1. **Training text** supplies the sequences the model learns to continue. A shipping notice and a recipe can both provide examples without being labeled by hand.
2. The **Tokenizer** converts that text into IDs so the network can operate on numbers.
3. **Next-token examples** pair preceding tokens with the token that actually comes next. Implementations can train on many positions in a sequence at once; thinking about one position makes the objective easier to see.
4. **Prediction and error** compares the model’s predicted distribution with the known next token. A *distribution* assigns a probability to each possible choice. The error is larger when the model assigns less probability to the expected token.
5. A **Weight update** changes the network’s numbers to reduce prediction error. The feedback arrow shows that the next training step uses the updated weights for **Prediction and error** on the next example or batch. The diagram shows training, not what happens when your Java service sends a request.

Predicting text at scale teaches the model more than spelling. To continue a worked example, it may need to track which variable was introduced earlier. To finish a customer email, it may need to connect “it” to the order from the previous sentence. The training objective rewards learning those relationships because they help predict what comes next. It does not independently reward checking a warehouse record.

Many chat models undergo additional training after this initial stage. That can make them better at following instructions, producing useful answers, or declining some requests. It changes what continuations the model tends to produce. It does not make every continuation true or give the model access to your systems. A convincing claim with no support in the available evidence is often called a *hallucination*. In order support, “shipped yesterday” is a hallucination if the model presents it as fact without evidence.

The input you send for a particular request is the *prompt*. In a chat application, that input often arrives as a sequence of messages instead of one raw string. The model can use facts in those messages for the current prediction without changing its weights. That distinction explains why providing `PACKING` can improve the next reply, but cannot teach the deployed model to remember that status in a separate request.

**Key points**
- Training changes weights; inference uses them to answer a request.
- Tokens are units of model input and output, not necessarily words.
- Predicting a plausible continuation and verifying a business fact are separate jobs.

## Give the Model Facts, Not a Guessing Task

Keep the order lookup and the writing task separate. The lookup answers a factual question: what does the order system say now? The model answers a writing question: how should we explain that status to a customer? If the record contains no delivery date, that missing value is part of the input, not a blank for the model to fill.

```mermaid
flowchart LR
    A["Order ID"] --> B["Order lookup"]
    B -->|"No facts available"| C["No reply drafted"]
    B -->|"Facts available"| D["Status and date fields"]
    D --> E["Model drafts wording"]
    E --> F["Review before sending"]
```
1. **Order ID** identifies the record the application needs. The ID alone does not tell the model anything about the current shipment.
2. **Order lookup** reads the application’s authoritative record after the application has checked access. If **No facts available** is the result, the flow goes to **No reply drafted**. A separate application response can explain that the status could not be retrieved.
3. When **Facts available** is the result, **Status and date fields** go forward. A missing date is represented explicitly so that the input distinguishes “unknown” from “omitted by accident.”
4. **Model drafts wording** turns those fields into a customer-facing suggestion. It neither performs the lookup nor sends a message.
5. **Review before sending** compares the suggestion with the record. The model can still introduce an unsupported promise, so review remains a separate step.

The examples use Spring AI’s `ChatClient`, a Java interface for making model requests. For OpenAI, use the `org.springframework.ai:spring-ai-starter-model-openai` starter and manage its version with the `org.springframework.ai:spring-ai-bom` BOM. A *starter* brings together dependencies for an integration; a *BOM* supplies their managed versions. The examples take a `ChatClient.Builder` through their constructors. In a Boot application using the starter’s auto-configuration, Spring can supply that builder if you register these classes as beans. The classes leave registration to your application so you can choose which one, if any, to expose.

The following `application.yml` selects a model available to your account. Environment variables let you change the model without editing Java and keep the API key out of the file.

```yaml
spring:
  ai:
    openai:
      api-key: "${OPENAI_API_KEY}"
      chat:
        options:
          model: "${SUPPORT_CHAT_MODEL}"
```

Here is the tempting version. It compiles, and a provider can return text, but the request cannot answer the factual question it asks.

```java
package com.example.orderai;

import org.springframework.ai.chat.client.ChatClient;

public final class GuessingOrderReply {
    private final ChatClient chatClient;

    public GuessingOrderReply(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    public String draft(String orderId) {
        return chatClient.prompt()
                .user("Tell the customer when order " + orderId + " will arrive.") // No order facts.
                .call()
                .content();
    }
}
```

A plausible reply from that method is a successful text generation, not a successful order lookup. Some models will ask for more information instead of guessing. Neither outcome makes this method a reliable source of order status.

In the better version, Java passes two values read from the record: the status and the estimated delivery date, if one exists. A *system message* is the instruction sent in the system role, such as the task and its constraints. A *user message* is content sent in the user role. Here the application uses that role to supply the facts for the task. The placement helps express the intent, but it does not enforce it.

```java
package com.example.orderai;

import java.time.LocalDate;
import java.util.Objects;
import java.util.Optional;
import org.springframework.ai.chat.client.ChatClient;

public final class GroundedOrderReply {
    private final ChatClient chatClient;

    public GroundedOrderReply(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    public Optional<String> draft(OrderStatus status, Optional<LocalDate> estimatedDelivery) {
        Objects.requireNonNull(status, "status");
        Objects.requireNonNull(estimatedDelivery, "estimatedDelivery");

        String facts = """
                Order status: %s
                Estimated delivery: %s
                """.formatted(status.name(),
                estimatedDelivery.map(LocalDate::toString).orElse("not available"));

        String reply = chatClient.prompt()
                .system("""
                        Write a short order update using only the supplied facts.
                        If the delivery date is not available, say so.
                        If a date is present, describe it as an estimate, not a promise.
                        """)
                .user(facts) // Supply the record, not just the identifier.
                .call()
                .content();

        return Optional.ofNullable(reply).filter(text -> !text.isBlank());
    }

    public enum OrderStatus {
        PACKING,
        SHIPPED,
        DELIVERED
    }
}
```

With `PACKING` and no date, an acceptable draft is “Your order is being packed. We don’t have an estimated delivery date yet.” That is an example of the desired meaning, not a guaranteed string. The `Optional` handles missing or blank text; it does not mean the draft is accurate. An error from the provider is also different from an empty draft. This method does not catch or disguise it.

The method deliberately receives a narrow set of facts. The model does not need the order ID to phrase this particular update, much less the customer’s address or the entire record. If every reply follows the same three status branches and a date rule, a Java template is probably the better implementation. Use a model when variation in wording has real value, not when a fixed sentence would already solve the problem.

**Key points**
- Let the application retrieve authorized facts; let the model draft from them.
- Represent missing business facts explicitly instead of asking the model to infer them.
- A prompt instruction guides generation; it does not validate the result.

## Under the Hood

Trace the call for `PACKING` with no estimated date. There are two distinct runtimes: the Java application that builds the request and the model-serving system that generates the text. A hosted provider can change how it schedules or runs a model without changing the Java interface. The steps below describe Spring AI’s request path and the generation loop used by a typical decoder-only transformer, the kind of model that writes by predicting one token after another.

```mermaid
sequenceDiagram
    participant App as Order app
    participant CC as ChatClient
    participant CM as ChatModel
    participant S as Model service
    participant M as Model
    App->>CC: Build messages and read content
    CC->>CM: Pass prompt for inference
    CM->>S: Send HTTP request
    S->>S: Format messages and tokenize input
    loop Until generation stops
        S->>M: Process prompt tokens on first step, continue from prior selection on later steps
        M-->>S: Return next-token scores
        S->>S: Select a token and check stopping conditions
    end
    S-->>CM: Return provider response with generated text and any metadata
    CM-->>CC: Return ChatResponse
    CC-->>App: Return text content
```
1. **Order app** asks **ChatClient** to build the request messages and read the resulting content. At this point, the application has already converted its status and date into text.
2. **ChatClient** passes the prompt to **ChatModel**, Spring AI’s interface for invoking a chat model. The prompt carries messages and can carry model options.
3. **ChatModel** uses its provider-specific implementation to send an HTTP request to **Model service**. Spring AI adapts the Java request to the provider’s protocol; it does not run the hosted model in the JVM.
4. **Model service** prepares the input, including the representation of the message roles, turns it into token IDs, and runs the **Model** on those IDs.
5. In **Until generation stops**, **Model** returns next-token scores. **Model service** selects a token and uses that choice to continue the sequence if generation is not finished. This diagram separates scoring from selection to show their responsibilities; those operations can run in the same serving process.
6. **Model service** returns a provider response containing the generated text and any metadata it supplies. This example requests a complete response, so the application is not receiving each choice as it happens.
7. **ChatModel** converts the provider response into a Spring AI `ChatResponse` and returns it to **ChatClient**. That object can contain more than the text, including metadata when the provider supplies it.
8. **ChatClient** returns the text content to **Order app**, where the code checks for missing or blank text. No step in this path compares the generated claims with the order record.

### From Java Objects to Token IDs

At application startup, Boot can configure an `OpenAiChatModel` for the provider, and the constructor in the example builds the `ChatClient` once. Neither operation trains the model or loads its weights into your service. On each call to `draft`, the Java method creates new request-specific text. At the model boundary, Spring AI represents the messages in a `Prompt` using types such as `SystemMessage` and `UserMessage`. `ChatModel.call(Prompt)` is the synchronous model operation. The fluent `call().content()` path executes the request when you ask for the content.

The Java-side data is objects and strings. On the wire, the content and role information are serialized into the provider’s request format. On the model side, the service prepares those messages in the format expected by the selected model. The effective input can include role markers or other formatting that was not part of your original strings. Counting the characters in `facts` does not tell you how many model input tokens the request uses.

With this synchronous path, the calling Java thread cannot move on to the next line of `draft` while the model response is outstanding. If a servlet handler calls it, that request remains in flight. Using a virtual thread can make waiting cheaper on the Java side, but it does not free an occupied HTTP connection, reduce the amount of GPU work, or remove the provider’s capacity limits.

### From Token IDs to One More Token

First, the model turns token IDs into *vectors*, which are arrays of numbers. An *embedding* here is the starting vector associated with a token ID. The model also needs information about position: “order shipped” is not the same sequence as “shipped order.” These numerical representations are the input to the network, not records retrieved from your database.

Next, the vectors pass through successive layers of a *transformer*, a neural network architecture that uses *attention*. Attention mixes information from different token positions. At a given position, it compares a representation of what that position is looking for, called a *query*, with representations of what allowed positions contain, called *keys*. The resulting weights control how much information it takes from the corresponding *values*. Other operations in each layer transform the result before it goes to the next layer. In a decoder-only model, a position can use earlier positions and itself, not future tokens.

In the example, information from “Estimated delivery: not available” can influence the representation used to predict the first reply token. This is a path by which an earlier phrase can matter to a later answer. It does not mean an attention weight explains why the model made a business claim, nor does the network check whether the date is actually missing from the database.

The model produces one score per vocabulary choice for the next position. Those raw scores are called *logits*. A mathematical operation called *softmax* can turn the scores into probabilities. One selection method takes the highest-scoring choice. Another, *sampling*, draws a token according to a distribution. *Temperature* changes how concentrated that distribution is before sampling: a lower positive value generally favors the high-scoring choices more strongly. Neither selection method tests the truth of a sentence. Choosing the same wrong answer every time would not make it correct.

In an ordinary generation loop, the selected token becomes part of the input for predicting the following token. That is why a partial reply matters. Once the model writes “Your order has shipped,” the rest of the reply is generated in the context of that claim. The loop stops when it meets a condition such as selecting an end-of-generation token or hitting the output limit. Hitting the limit can leave a sentence unfinished.

### Where the Time and Memory Go

Serving systems commonly distinguish *prefill*, which processes the input tokens and produces the first next-token scores, from *decoding*, which continues generation using the selected tokens. Prefill can process many input positions together. In the ordinary decoding loop, each next choice depends on what has already been selected. This is why producing a long answer is a different cost from accepting a long prompt, even when both lengths are measured in tokens.

A serving system can retain previously computed attention keys and values in a per-sequence data structure called the *key-value cache*, or *KV cache*. When generating the next token, the model can reuse those values instead of recomputing them for all earlier tokens. The cache saves calculation at the cost of memory, and longer sequences need more of it. It is temporary inference state, not a saved conversation that a later unrelated request can rely on.

The provider can *batch* requests, meaning it groups work from multiple requests into model computations, often on GPUs or other accelerators designed for numerical work. More batching can improve total work completed, but requests can also wait for scheduling or available memory. A longer request can increase the amount of work or memory needed even when your Java code and its thread count do not change. The choice of serving hardware and batching policy is the provider’s, not `ChatClient`’s.

### See It Yourself

Set a debugger breakpoint in `org.springframework.ai.openai.OpenAiChatModel.call(Prompt)`, then invoke `GroundedOrderReply.draft` with a synthetic order. Inspect the `Prompt` and confirm that the two messages contain the instruction and the fields you intended to send. Or ask for `chatResponse()` instead of `content()` on a test call and inspect its metadata for usage counts if your provider returns them. You can observe the Java request and response this way; a hosted API does not ordinarily expose its layer calculations or scheduling through that response. Use test data rather than enabling full message logging for customer traffic.

**Key points**
- Spring AI prepares and sends a request; the model service generates the tokens.
- The model scores possible next tokens; the serving system selects a continuation.
- Prefill processes input, and decoding grows the output one choice at a time.
- The KV cache saves attention work during generation; it is not application memory.

## What Breaks Under Load

A short support request can get slow if your application prepends the entire ticket history to every call. The *context window* is the amount of token context a model can handle for a request. Message formatting and output allowance can consume some of that capacity; the exact rules depend on the provider and model. Even a request that fits can be costly. The model must process input that you include, and irrelevant details can make it harder to use the current fact. An old “awaiting payment” message does not belong in a one-sentence reply about an order that is now `PACKING`.

*Latency* is the time a request takes to return. Under load, some of it is spent waiting for capacity before generation even begins. Long inputs increase prefill work; long answers extend decoding. Meanwhile, your own service holds outstanding requests and can exhaust its connection pool or accumulate a queue. Sending every slowed request again adds work at the worst time and can create another billable generation.

```mermaid
flowchart LR
    A["Order update request"] --> B["Read current order facts"]
    B -->|"Record retrieved"| C{"Draft capacity available?"}
    B -->|"Lookup failed or no record"| G["Return application-controlled response"]
    C -->|"Yes"| D["Ask for a short draft"]
    C -->|"No"| E["Use status template"]
    D -->|"Usable draft"| F["Review draft"]
    D -->|"No usable draft"| E
```
1. **Order update request** enters the application. **Read current order facts** retrieves the authoritative status and any estimated date. If the lookup fails or returns no record, return an application-controlled response without calling the model or using the status template.
2. **Draft capacity available** checks whether the application can accept another in-flight model call within its operational limits. This is an application decision, not a question for the model.
3. On **Yes**, **Ask for a short draft** sends only the facts needed for this reply. A short output reduces generation work and gives the reviewer less text to check.
4. On **No**, **Use status template** formats those same facts without calling the provider. The application does not need to queue indefinitely just to vary the wording.
5. A **Usable draft** goes to **Review draft**; “usable” here means nonblank and suitable for review, not verified as true. **No usable draft**, including a provider failure that the application chooses to handle as a fallback, goes to **Use status template**.

A *fallback* is the alternate behavior you use when the preferred path cannot complete. For this feature, the safest fallback uses the same facts as the draft. It does not invent a different status and does not pretend a failed model call succeeded. Here is the Java side of that branch. The caller can also use it directly when it decides not to attempt a model call.

```java
package com.example.orderai;

import java.time.LocalDate;
import java.util.Objects;
import java.util.Optional;

public final class OrderStatusTemplate {

    public String render(GroundedOrderReply.OrderStatus status,
                         Optional<LocalDate> estimatedDelivery) {
        Objects.requireNonNull(status, "status");
        Objects.requireNonNull(estimatedDelivery, "estimatedDelivery");

        String statusText = switch (status) {
            case PACKING -> "Your order is being packed.";
            case SHIPPED -> "Your order has shipped.";
            case DELIVERED -> "Your order has been delivered.";
        };

        if (status == GroundedOrderReply.OrderStatus.DELIVERED) {
            return statusText;
        }

        String dateText = estimatedDelivery
                .map(date -> "The estimated delivery date is " + date + ".")
                .orElse("We don’t have an estimated delivery date yet."); // Missing stays missing.
        return statusText + " " + dateText;
    }
}
```

The template is safe to call only once you have the record. A timeout from the order system is not the same as a record with an empty delivery date. In the first case, you do not know the current status; in the second, you know the status and know the record has no date. Those conditions should produce different application responses.

Measure model call duration, input and output token usage when available, and how often you take the fallback. Counts and durations can tell you that an update grew slower without storing the customer text. Evaluate the wording separately: keep a few example records with missing dates, estimated dates, and delivered orders. Check that drafts preserve status and distinguish estimates from promises. A fast response that changes `PACKING` to “shipped” is still a failed draft.

**Key points**
- Limit input to facts that help and output to the length the task needs.
- Bound the number of outstanding model calls rather than building an unbounded queue.
- Keep a deterministic fallback that uses the same authoritative facts.
- Measure speed and factual quality separately.

## What a Large Language Model Is NOT

The most useful design question is not “Can it answer?” It is “Which part of the answer can it be responsible for?” Draw the boundaries around facts, request state, and decisions before choosing what to put in a prompt.

```mermaid
flowchart LR
    A["Order support feature"] --> B["Order system owns facts"]
    A --> C["Application owns request state"]
    A --> D["Policy code owns decisions"]
    A --> E["Model proposes wording"]
```
1. **Order support feature** is the whole customer-facing capability. Its responsibilities belong to different components.
2. **Order system owns facts** means the authoritative status comes from the system that records fulfillment. The model receives facts; it does not replace that system.
3. **Application owns request state** means Java decides which order and prior messages, if any, belong in this request.
4. **Policy code owns decisions** means explicit application rules control permissions and consequential actions. Generated prose cannot grant authorization.
5. **Model proposes wording** means the model can use the facts and context to produce a draft. A draft changes neither the record nor the policy.

### Not a Database

A database can give your service the current persisted value of a field for a key. A language model can generate text that resembles an answer to the same question, but it has not performed that lookup. It may have learned how parcel tracking works in general, which helps it talk about shipments. That is different from knowing what happened to `A1042`. Keep the database lookup even when the model’s unaided answer sounds plausible.

### Not a Conversation Store

The English sentence “What about the other one?” refers to something earlier. A model can use the earlier text if that text is part of the effective input. It cannot resolve the reference reliably if all it receives is that sentence. A provider or application can save previous messages and arrange to include them, but that is storage and request assembly, not a weight update. For order support, the current order ID and current status are often more useful than a long replay of old replies.

### Not a Rules Engine

A rules engine applies explicit conditions to reach a decision, such as “allow a refund only after these checks pass.” A prompt that says “follow our refund policy” is not equivalent to code that checks the actual conditions. For this lesson’s draft, the system instruction says not to promise an estimated date; that instruction can still be violated. If a promise must never appear in an automated reply, use fixed wording for that part or require review. Reducing randomness does not turn a writing instruction into an invariant.

**Key points**
- The model does not own live facts, conversation state, or business decisions.
- Pass earlier context only when it helps answer the current request.
- Put conditions that must always hold in application code or an explicit review step.

## Putting It All Together

Return to order `A1042`. The lookup reports `PACKING` and no estimated date. Your application turns those two values into a small request. Spring AI sends the messages to the provider; the provider turns its input into tokens and generates a continuation. Your application receives text, not proof. It checks that a draft exists and routes it for review, or uses a template when a draft is unnecessary or unavailable.

```mermaid
flowchart LR
    A["Look up A1042"] --> B["PACKING and no date"]
    B --> C["Build two messages"]
    C --> D["Generate draft tokens"]
    D -->|"Nonblank draft"| E["Compare draft to record"]
    D -->|"No draft or handled provider failure"| G["Use template instead"]
    E -->|"Facts preserved"| F["Approve wording"]
    E -->|"Unsupported claim"| G["Use template instead"]
```
1. **Look up A1042** reads the order through the application’s authorized workflow.
2. **PACKING and no date** is the factual result. No date means no estimate is available, not that delivery is impossible.
3. **Build two messages** puts the writing constraints in the system message and the order facts in the user message. An order ID and the rest of the customer’s record are not needed in this prompt.
4. **Generate draft tokens** is the repeated scoring and selection process in the model service. The resulting text can express the facts well, but generation does not verify them.
5. If no draft is available or the application handles a provider failure, go to **Use template instead**. Otherwise, **Compare draft to record** checks what the draft asserts against the status and date fields. Check the meaning, not just whether the word “packing” appears.
6. On **Facts preserved**, **Approve wording** allows the draft to proceed through the application’s normal send flow.
7. On **Unsupported claim**, **Use template instead** preserves the record’s facts without asking the model to correct its own work.

The same split works for an order with a date. If the record says `SHIPPED` with an estimate of `2027-01-09`, then “Your order has shipped, and delivery is estimated for January 9, 2027” preserves the meaning. “Your order will arrive on January 9” does not: it changes an estimate into a promise. That difference is visible to a reviewer even though both sentences are fluent and both contain the right date.

Start with the simplest product that meets the need. If a status template gives support agents everything they need, ship the template. If agents benefit from draft wording they can adapt, use the model for that part and keep the template available. The useful boundary is the one you can explain on a bad day: when the provider is slow or the draft is wrong, the order record is still authoritative and the application still knows what to do.

**Key points**
- Retrieve and authorize business facts before requesting generated text.
- Treat model output as proposed wording, not evidence.
- Choose a template when variation is not worth the latency, cost, and review.
