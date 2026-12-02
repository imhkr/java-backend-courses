# The java.time API

A parcel service takes bookings for a pickup at 02:30 in Berlin. The booking form sends `2026-10-25T02:30`, and the backend saves it. That looks precise until the clocks go back: on that date, Berlin has two different moments that both show 02:30.

The first implementation accepts the booking without asking which 02:30 the customer means. Java chooses the earlier occurrence when the service attaches the Berlin time zone using its default rules. The code behaves as designed, but a customer who meant the later occurrence gets a pickup an hour early.

The same service gives customers 15 minutes to confirm. That rule is different: the deadline should be 15 minutes after the booking was received, even if the wall clock jumps backward. Treating both rules as arithmetic on the displayed time makes the deadline ambiguous too.

After the fix, the service treats the two rules separately. It asks the customer to choose an occurrence when the pickup time is ambiguous, then stores the chosen moment. It calculates the confirmation deadline on the timeline and uses Berlin time only when displaying the result to the customer.

**`java.time` is Java’s date and time API, with separate types for calendar dates, wall-clock times, timeline moments, and amounts of time.**

## Pick the Type That Matches the Rule

Start with a question: does the value tell you *when something happened*, or does it tell you *what a clock or calendar should show*? A payment receipt and a pickup form both contain a date and a time, but they don't necessarily contain the same information.

An `Instant` is a point on Java’s timeline. It holds a count of seconds relative to the Unix epoch, `1970-01-01T00:00:00Z`, plus a nanosecond fraction. The `Z` means a zero offset from Coordinated Universal Time, or UTC. Use an `Instant` for a received time, a confirmed pickup moment, or a deadline that you need to compare with another moment. It does not preserve the time zone a person saw.

A `LocalDate` is a calendar date without a time of day, such as `2026-10-25`. A `LocalTime` is a time of day without a date, such as `02:30`. A `LocalDateTime` combines the two without saying where that clock reading applies. Here, *local* does not mean the time zone of the machine running Java. It means the value contains no offset or zone at all. Berlin 02:30 and Tokyo 02:30 can have the same `LocalDateTime` without being the same moment.

A `ZoneOffset` is the difference between a local clock reading and UTC, such as `+01:00`. An `OffsetDateTime` combines a local date and time with that offset. It identifies an instant and preserves the offset the sender supplied, but it does not say which region’s rules produced the offset. A `ZoneId` such as `Europe/Berlin` names a region whose rules can assign different offsets on different dates. A `ZonedDateTime` combines the local date and time, the zone ID, and the applicable offset. The resolved offset matters: without it, the two Berlin occurrences would still look identical.

```mermaid
flowchart TD
    A["Business rule"] --> B["Timeline moment"]
    A --> C["Calendar or wall-clock value"]
    B --> D["Instant"]
    B --> E["OffsetDateTime"]
    C --> F["LocalDate, LocalTime, or LocalDateTime"]
    F -->|LocalDateTime with both date and time| G["ZoneId and offset choice"]
    G --> H["ZonedDateTime"]
    H --> D
```
1. Start with the **Business rule**. Decide whether it describes a **Timeline moment** or a **Calendar or wall-clock value**.
2. For a **Timeline moment**, use **Instant** when only the moment matters, or **OffsetDateTime** when you also need the sender’s offset.
3. For a **Calendar or wall-clock value**, use **LocalDate, LocalTime, or LocalDateTime** according to which fields the rule needs. A pickup form needs both the date and the time.
4. To turn that pickup into one occurrence, supply a **ZoneId and offset choice**. The zone determines the valid offsets; the customer chooses between them if there are two.
5. The resulting **ZonedDateTime** keeps the local fields, zone, and selected offset together. Convert it to an **Instant** when you need to store or compare just the moment.

The direction of conversion matters. Given an instant and a zone, the zone rules yield one offset for that instant. Given a local date-time and a zone, you might get zero offsets, one offset, or two. A **gap** is a range of local times skipped when the clock moves forward. An **overlap** is a range repeated when the clock moves backward. These are properties of the zone’s rules, not malformed dates.

For example, `2026-10-25T02:30+02:00` and `2026-10-25T02:30+01:00` identify `2026-10-25T00:30:00Z` and `2026-10-25T01:30:00Z` respectively. If a client sends both a zone and an offset, validate that the offset was actually in effect at the requested local time. A syntactically valid offset does not prove that it belongs to the named zone.

**Key points**
- Use `Instant` for a moment and `LocalDateTime` for a clock reading that has not been resolved to a moment.
- A `ZoneOffset` is a displacement from UTC; a regional `ZoneId` supplies rules across dates.
- An instant maps to one local reading in a zone; a local reading can map to zero, one, or two instants.

## Make Time Decisions Explicit in Code

The booking form uses `uuuu-MM-dd HH:mm`: a four-digit year for ordinary booking dates, followed by month, day, hour on a 24-hour clock, and minute. A strict parser rejects impossible calendar dates, such as February 30. Time-zone resolution is a separate decision. October 25 at 02:30 is a valid calendar reading even though Berlin repeats it.

The following code is legal Java and may be right for a product that explicitly wants Java’s defaults. It is wrong for the booking contract because it silently chooses an occurrence in an overlap and silently moves the requested local time forward by the length of a gap.

```java
package com.example.pickup;

import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;

public final class DefaultPickupResolution {
    public Instant resolve(LocalDateTime localTime, ZoneId zone) {
        return localTime.atZone(zone).toInstant(); // Applies defaults before the customer chooses.
    }
}
```

Use strict parsing to validate the local fields, then ask `ZoneRules` which offsets match. The `getValidOffsets` result has no entries in a gap, one in the usual case, and two in an overlap. The implementation below rejects missing choices in overlaps and invalid supplied choices in all cases. It also returns the two options in its error message for this small example; a production API can return them in a separate structured field.

```java
package com.example.pickup;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.ResolverStyle;
import java.util.List;
import java.util.Locale;
import java.util.Optional;

public final class PickupTimes {
    private static final DateTimeFormatter BOOKING_INPUT =
            DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm", Locale.ROOT)
                    .withResolverStyle(ResolverStyle.STRICT);

    public ZonedDateTime resolve(
            String input, ZoneId zone, Optional<ZoneOffset> selectedOffset) {
        LocalDateTime localTime = LocalDateTime.parse(input, BOOKING_INPUT);
        List<ZoneOffset> validOffsets = zone.getRules().getValidOffsets(localTime);

        if (validOffsets.isEmpty()) {
            throw new IllegalArgumentException("Pickup time falls in a clock gap: " + input);
        }

        ZoneOffset offset = selectedOffset.orElseGet(() -> {
            if (validOffsets.size() != 1) {
                throw new IllegalArgumentException("Choose a pickup offset: " + validOffsets);
            }
            return validOffsets.getFirst();
        });

        return ZonedDateTime.ofStrict(localTime, offset, zone); // Rejects an invalid choice.
    }
}
```

The formatter is immutable, so calls can share it. Its pattern uses `uuuu` for the year rather than `yyyy` for year-of-era, which can require era information during strict resolution. `Locale.ROOT` makes the locale choice explicit; for text meant for people, choose the display locale separately. Strict parsing gives a valid `LocalDateTime`, not a valid appointment. `ofStrict` handles the zone-and-offset part of that contract.

```mermaid
flowchart TD
    A["Booking text"] --> B["Strict parser"]
    B -->|invalid fields| C["Reject input"]
    B -->|valid fields| D["Valid offsets"]
    D -->|zero| C
    D -->|one| E["Use sole offset or validate choice"]
    D -->|two| F["Require customer choice"]
    F -->|missing| C
    F -->|selected| G["Strict zone resolution"]
    E --> G
    G -->|invalid offset| C
    G -->|valid offset| H["Resolved pickup"]
```
1. Send **Booking text** to the **Strict parser**. Invalid fields reach **Reject input**; valid fields produce the local date-time used to find **Valid offsets**.
2. Zero **Valid offsets** means the local clock skipped the requested time. Go to **Reject input** rather than moving the pickup.
3. One valid offset means **Use sole offset or validate choice**: use it if none was supplied, or pass the supplied offset through for validation.
4. Two valid offsets means **Require customer choice**. If the choice is missing, go to **Reject input**; if it was selected, pass it to **Strict zone resolution**.
5. **Strict zone resolution** also receives the result from the one-offset branch. It sends an invalid offset to **Reject input** and returns a **Resolved pickup** only when the offset fits the local time and zone.

Treat malformed fields, a gap, a missing overlap choice, and a mismatched offset as input errors, but distinguish them when explaining what the client should do next. Retyping the same value will not fix a gap. Choosing a valid offset will fix an overlap. `LocalDateTime.parse` reports invalid date-time text with `DateTimeParseException`; `ZonedDateTime.ofStrict` reports an invalid offset with `DateTimeException`. Neither requires a retry.

**Key points**
- Strict field parsing and strict zone resolution answer different questions.
- `LocalDateTime.atZone` is a default policy, not validation of the customer’s choice.
- Use `getValidOffsets` to expose ambiguity and `ZonedDateTime.ofStrict` to enforce the selection.

## Under the Hood

Follow the overlap example through `LocalDateTime.parse`, `ZoneRules.getValidOffsets`, `ZonedDateTime.ofStrict`, and `toInstant`. The important boundary is where an ordinary calendar reading becomes a single timeline coordinate. Parsing does not cross that boundary. Choosing a valid offset does.

```mermaid
sequenceDiagram
    participant C as Booking caller
    participant P as PickupTimes
    participant F as Formatter
    participant R as Rules
    participant Z as ZonedDateTime
    participant I as Instant
    C->>P: Resolve pickup with plus one selected
    P->>F: Parse booking text
    F-->>P: Local date and time
    P->>R: Find valid offsets
    R-->>P: Plus two and plus one
    P->>Z: Build with plus one
    Z->>R: Validate chosen offset
    R-->>Z: Offset is valid
    Z-->>P: Resolved pickup
    P-->>C: Return resolved pickup
    C->>Z: toInstant()
    Z->>I: Create from seconds and nanos
    I-->>Z: Timeline value
    Z-->>C: Return pickup instant
```
1. **PickupTimes** calls the **Formatter** through `LocalDateTime.parse`. The **Formatter** reads the input fields, resolves them, and supplies the local date and time. There is no offset in that result.
2. **PickupTimes** gets **Rules** from the zone and asks for the valid offsets at that local time. **Rules** returns plus two hours followed by plus one hour for this Berlin overlap.
3. With the customer’s plus-one choice, **PickupTimes** asks **ZonedDateTime** to build the pickup. **ZonedDateTime** consults **Rules** to validate the choice. **Rules** confirms it is valid, and **ZonedDateTime** returns the resolved pickup to **PickupTimes**.
4. The final calls represent conversion at the booking boundary, once the resolved pickup is available. **PickupTimes** hands back the resolved value, and the booking caller invokes `toInstant` on **ZonedDateTime**. The conversion creates an **Instant** from seconds and nanoseconds; **Instant** supplies the timeline value that **ZonedDateTime** returns to the caller.

### Before and During the Call

When Java initializes `PickupTimes`, it builds `BOOKING_INPUT` once. `DateTimeFormatter.ofPattern` interprets the pattern when creating the formatter, not for each booking. Think of the resulting object as a reusable description of which fields to read and in what order. Each parse has its own working state; the shared formatter does not hold the last booking’s fields.

At runtime, `LocalDateTime.parse(text, formatter)` uses `DateTimeFormatter.parse` with a query that extracts a `LocalDateTime`. Parsing proceeds in two phases: first it reads fields such as the year, month, day, hour, and minute; then it resolves those fields into a consistent date and time. Strict resolution rejects February 30 instead of adjusting it. Because the pattern contains no seconds, the resolved time is 02:30 with zero seconds and nanoseconds. No step asks for the machine’s default time zone.

The zone arrives independently. `ZoneId.of("Europe/Berlin")` identifies a region; the JDK supplies regional rules through `ZoneRulesProvider`. The region ID is not interpreted as “the offset Berlin has right now.” The `ZoneRules` object represents offsets and transitions across time. A transition records the offset before and after a clock change. Given a *local* date-time, `getValidOffsets` uses those rules to distinguish an ordinary reading from a gap or overlap. In the overlap it returns the earlier occurrence’s offset first. For this example, subtracting two hours lands at 00:30 UTC, and subtracting one lands at 01:30 UTC.

The business decision is the code between the two rule lookups. `PickupTimes` decides whether it needs a choice; `ZonedDateTime.ofStrict` checks whether the resulting offset is valid. Keeping the check at construction matters because the selected offset might come from a stale form, a different zone, or a client that did not use your form at all. A valid `ZonedDateTime` retains the local date-time, offset, and zone ID, so the chosen occurrence does not have to be inferred later.

Finally, `toInstant` turns the date into a day count relative to the epoch, combines it with the local time’s seconds of day, and subtracts the offset in seconds. It carries the nanosecond fraction into `Instant.ofEpochSecond`. Because the offset is already known, this conversion does not resolve the overlap again. It does not read the current time either. These operations run synchronously on the calling thread; parsing and conversion do not start a timer, create a worker, or make a network request for zone rules.

### See It Yourself

Run `InspectPickup` with `PickupTimes` on the classpath. The first line reports two valid offsets, `+02:00` followed by `+01:00`. The second prints `2026-10-25T01:30:00Z`. The third shows an empty list for `2026-03-29T02:30`, a reading Berlin skipped when the clocks moved forward. In a debugger, put a breakpoint on the `getValidOffsets` call in `PickupTimes.resolve`. Step over it to see the two offsets before `ZonedDateTime.ofStrict` validates the customer’s selection.

```java
package com.example.pickup;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Optional;

public final class InspectPickup {
    public static void main(String[] args) {
        ZoneId berlin = ZoneId.of("Europe/Berlin");
        LocalDateTime overlap = LocalDateTime.parse("2026-10-25T02:30");
        LocalDateTime gap = LocalDateTime.parse("2026-03-29T02:30");

        System.out.println(berlin.getRules().getValidOffsets(overlap));
        System.out.println(new PickupTimes()
                .resolve("2026-10-25 02:30", berlin, Optional.of(ZoneOffset.ofHours(1)))
                .toInstant());
        System.out.println(berlin.getRules().getValidOffsets(gap));
    }
}
```

**Key points**
- A formatter reads and resolves calendar fields; it does not look up Berlin’s rules for this pattern.
- `ZoneRules` exposes ambiguity; `ZonedDateTime.ofStrict` validates the selected offset.
- `toInstant` uses the resolved offset and does not read the clock or consult the zone rules again.

## Keep Deadlines, Calendars, and Timers Separate

A `Duration` is an amount of time measured in seconds and nanoseconds. `Duration.ofDays(1)` is exactly 24 hours. A `Period` is a calendar amount expressed in years, months, and days. `Period.ofDays(1)` means one calendar day, which is not necessarily 24 elapsed hours in a region. The distinction shows up when the business asks for “tomorrow at noon” rather than “24 hours from now.”

```java
package com.example.pickup;

import java.time.Duration;
import java.time.Period;
import java.time.ZoneId;
import java.time.ZonedDateTime;

public final class ComparePickupDays {
    public static void main(String[] args) {
        ZonedDateTime start = ZonedDateTime.of(
                2026, 10, 24, 12, 0, 0, 0, ZoneId.of("Europe/Berlin"));

        ZonedDateTime wrong = start.plus(Duration.ofDays(1)); // Adds exactly 24 hours.
        ZonedDateTime right = start.plus(Period.ofDays(1)); // Advances the local date.

        System.out.println(wrong); // 2026-10-25T11:00+01:00[Europe/Berlin]
        System.out.println(right); // 2026-10-25T12:00+01:00[Europe/Berlin]
    }
}
```

The second result is 25 elapsed hours after the start and is right **for the noon rule**. `ZonedDateTime.plusDays(1)` also uses calendar-day arithmetic. Neither method enforces your booking policy if the target reading falls in a gap or overlap. For a recurring pickup whose wall-clock time must not shift silently, advance the `LocalDate`, combine it with the requested `LocalTime`, and resolve the result against the zone for each occurrence.

```mermaid
flowchart TD
    A["What must stay the same"] --> B["Elapsed amount"]
    A --> C["Local clock reading"]
    A --> D["Process runtime budget"]
    B --> E["Instant plus Duration"]
    C --> F["Calendar date plus Period"]
    F --> G["Resolve each local occurrence"]
    D --> H["System.nanoTime difference"]
```
1. Start with **What must stay the same**: the **Elapsed amount**, the **Local clock reading**, or the **Process runtime budget**.
2. For an **Elapsed amount**, use **Instant plus Duration**. A 15-minute confirmation window adds the same amount to the timeline regardless of the local display.
3. For a **Local clock reading**, use **Calendar date plus Period** to advance the calendar. Then **Resolve each local occurrence** with the zone and the booking policy, because rules can be different on the next date.
4. For a **Process runtime budget**, use a **System.nanoTime difference**. Subtract two readings from the same JVM to measure elapsed time without relying on the wall clock.

A `Clock` is a source of the current instant with an associated zone. Pass it into code that asks whether a persisted deadline has arrived. Use `Clock.systemUTC()` where you assemble the production service and `Clock.fixed(...)` when you need a deterministic test. Decide the boundary explicitly: in this booking contract, the deadline itself is already too late. The equivalent test is `!now.isBefore(deadline)`, not `now.isAfter(deadline)`.

Use `System.nanoTime()` for a different job: a timeout or elapsed measurement inside one running JVM. Its origin is arbitrary; the number is not epoch nanoseconds, is not portable to a different JVM, and cannot be displayed as a date. The system wall clock can be corrected forward or backward. Under load, the distortion can turn a short retry budget into extra work or make the service give up early if it measures elapsed time using wall-clock subtraction.

```java
package com.example.pickup;

import java.time.Duration;

public final class RetryBudget {
    public boolean exhausted(long startedNanos, Duration budget) {
        return System.nanoTime() - startedNanos >= budget.toNanos(); // Compare elapsed time.
    }
}
```

Capture `startedNanos` with `System.nanoTime()` before the first attempt. Give the helper a nonnegative budget that fits in a `long` nanosecond count. Recheck it before retries and give blocking operations their own timeout from the remaining budget. The arithmetic does not stop a call that is already waiting on a remote service. During an outage, a perfectly calculated budget is still useless if each blocked call can occupy a worker past it.

Think about queues as well. If the contract says “15 minutes after receipt,” record the receipt instant when the request enters the service, not when a worker finally processes it. Otherwise, a growing queue quietly extends each customer’s confirmation window. When multiple machines enforce the same persisted deadline with their own clocks, clock skew can give different answers near the boundary. If that difference is unacceptable, enforce the decision at a single authority for that operation.

**Key points**
- Use `Duration` for elapsed time and `Period` for years, months, and days on a calendar.
- Capture the instant at the business event that starts the clock, not at a later processing step.
- Use an injected `Clock` for absolute deadlines and `System.nanoTime()` differences for local runtime budgets.

## What the java.time API Is NOT

```mermaid
flowchart TD
    A["java.time value"] --> B["Appointment policy"]
    A --> C["Execution mechanism"]
    A --> D["Persistence contract"]
```
1. A **java.time value** gives you calendar or timeline information. It supplies data for the three decisions shown here; it does not make them for you.
2. **Appointment policy** says how to handle a skipped or repeated local time. A time value cannot tell you whether a customer would accept a different pickup.
3. An **Execution mechanism** runs work when it is due. A time value can tell the mechanism what is due but cannot wake a worker.
4. A **Persistence contract** says which fields survive storage or transmission. A time value can contain more information than the destination format preserves.

### Not an Appointment Policy

A gap can mean “offer the next available slot” for a call center and “reject this booking” for a regulated handoff. The library cannot pick between them. Likewise, a confirmed pickup already reduced to an `Instant` is fixed on the timeline, while “every Tuesday at 09:00 in Berlin” is a calendar rule. Storing only the first resolved instant loses the intent of the recurring schedule.

Zone rules can change when authorities change civil time. If your contract promises the same local clock reading for future occurrences, keep the local rule and regional zone and define when you resolve future bookings. If the contract promises a fixed instant once confirmed, preserve that instant rather than recomputing it during reads. When the original local input or offset matters for auditing, preserve those facts too. Do not rely on a future rules update to reconstruct exactly what the customer saw.

### Not a Scheduler

Calling `receivedAt.plus(Duration.ofMinutes(15))` calculates a deadline. Nothing executes at that instant merely because the value exists. For example, a process that stops at 01:39 UTC cannot run its in-memory expiration check at 01:40 UTC. Storing the deadline lets a later worker find overdue work, but the worker still needs a mechanism to discover it and a rule for handling duplicates.

Also distinguish a late notification from a late authorization. An expiration email may be delayed by a backlog. The confirmation operation should still check the stored deadline before accepting the booking, rather than assuming an expiration worker has processed it. If confirmation and expiration can race, enforce the state change atomically in the system that owns the booking. `Instant` gets the comparison right; it does not make a read followed by a write atomic.

### Not a Persistence Contract

`Instant.toString()` is useful for exchanging a machine timestamp as ISO-8601 text. The inverse for that contract is `Instant.parse(...)`. If you need the sender’s original offset, an offset-bearing text contract can use `OffsetDateTime.parse(...)`. If you need the original regional zone, include it explicitly in the contract. A `+01:00` offset cannot tell you whether the sender selected Berlin or another region.

Decide precision at the boundary as well. Java can hold nanoseconds, but a system storing whole milliseconds cannot preserve them. Test the round trip with a value that actually has a sub-millisecond fraction. For example, `Instant.ofEpochMilli(value.toEpochMilli())` converts through milliseconds and cannot recover the discarded fraction. If one part of your service compares the precise deadline and another compares a truncated copy, requests right at the boundary can get different answers. Choose the precision once and apply it consistently before storage and comparison.

**Key points**
- Preserve the distinction between a fixed confirmed instant and a future local scheduling rule.
- Persist a deadline if it must survive restart; use a separate mechanism to execute overdue work.
- Test what your storage and wire formats preserve: instant, offset, regional zone, and precision are separate choices.

## Putting It All Together

Here is the booking contract in one place: accept one local pickup reading, resolve it strictly, and keep the chosen pickup instant. Set the confirmation deadline 15 minutes after receipt. Later, compare the current instant with that deadline. The clock zone does not affect either comparison; the pickup zone is used when interpreting the customer’s input and displaying the chosen moment.

```mermaid
flowchart TD
    A["Receive booking request"] --> B["Capture receipt instant"]
    B --> C["Resolve pickup"]
    C -->|invalid or ambiguous| D["Return input error"]
    C -->|valid| E
    B -->|receipt instant| E["Build booking times"]
    E --> F["Read current instant on confirmation"]
    F --> G["Before deadline"]
    G -->|yes| H["Confirmation allowed"]
    G -->|no| I["Confirmation expired"]
```
1. **Receive booking request** and **Capture receipt instant** before handing work to a queue. The receipt supplies the timeline start of the confirmation window.
2. **Resolve pickup** using the local reading, the booking zone, and any offset choice. Invalid or unresolved input goes to **Return input error** rather than becoming a booking.
3. For a valid pickup, **Build booking times** from the resolved pickup and the captured receipt instant. The receipt feeds this step directly because the deadline is independent of the pickup time.
4. On a later confirmation attempt, **Read current instant on confirmation** and check **Before deadline** against the stored value.
5. If the comparison is true, return **Confirmation allowed** for the time check. If it is false, including exact equality, return **Confirmation expired**.

```java
package com.example.pickup;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.Objects;
import java.util.Optional;

public final class PickupBookingService {
    private static final Duration CONFIRMATION_WINDOW = Duration.ofMinutes(15);

    private final PickupTimes pickupTimes;
    private final Clock clock;

    public PickupBookingService(PickupTimes pickupTimes, Clock clock) {
        this.pickupTimes = Objects.requireNonNull(pickupTimes);
        this.clock = Objects.requireNonNull(clock);
    }

    public BookingTimes book(
            Instant receivedAt, String input, ZoneId zone, Optional<ZoneOffset> offset) {
        ZonedDateTime pickup = pickupTimes.resolve(input, zone, offset);
        return new BookingTimes(
                pickup.toInstant(), zone, receivedAt.plus(CONFIRMATION_WINDOW));
    }

    public boolean canConfirm(BookingTimes booking) {
        return clock.instant().isBefore(booking.confirmBy()); // Equality is expired.
    }

    public record BookingTimes(Instant pickupAt, ZoneId pickupZone, Instant confirmBy) {
        public ZonedDateTime pickupForDisplay() {
            return pickupAt.atZone(pickupZone);
        }
    }
}
```

Pass the receipt instant from the request boundary. Passing it as data rather than reading the clock again inside `book` keeps the contract intact if the call moves to a worker later. The example keeps the zone for display and does not keep the original local text as audit evidence. `pickupForDisplay` renders the fixed instant using the rules associated with the stored `ZoneId`. A deployment that reloads the zone ID under updated rules may render the same instant differently. If you promise to reproduce the original display even after a rules update, store the original local reading and selected offset as well.

The boundary is worth testing with a fixed clock, not with `Thread.sleep`. The following program creates the later Berlin pickup and checks one instant immediately before the confirmation deadline and one exactly at it. It throws if the result differs, without depending on whether JVM assertions are enabled.

```java
package com.example.pickup;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Optional;

public final class VerifyPickupBooking {
    public static void main(String[] args) {
        PickupTimes pickupTimes = new PickupTimes();
        Instant receivedAt = Instant.parse("2026-10-25T00:40:00Z");
        Instant deadline = Instant.parse("2026-10-25T00:55:00Z");
        PickupBookingService beforeDeadline = new PickupBookingService(
                pickupTimes, Clock.fixed(deadline.minusNanos(1), ZoneOffset.UTC));
        PickupBookingService atDeadline = new PickupBookingService(
                pickupTimes, Clock.fixed(deadline, ZoneOffset.UTC));

        PickupBookingService.BookingTimes booking = beforeDeadline.book(
                receivedAt, "2026-10-25 02:30",
                ZoneId.of("Europe/Berlin"), Optional.of(ZoneOffset.ofHours(1)));

        if (!booking.pickupAt().equals(Instant.parse("2026-10-25T01:30:00Z"))
                || !booking.confirmBy().equals(deadline)
                || !beforeDeadline.canConfirm(booking)
                || atDeadline.canConfirm(booking)) {
            throw new AssertionError("Pickup occurrence or confirmation boundary is wrong");
        }
    }
}
```

For this service, the decisive tests are not ten ordinary Wednesdays. They are a skipped local time, both offsets in a repeated hour, an offset the zone never offered, and the exact confirmation boundary. Test those cases wherever the meaning can change: when reading input, when turning it into an instant, and when reading it back from storage. That is how you keep a correct use of `java.time` from becoming an incorrect booking.

**Key points**
- Resolve a local appointment with its zone and the customer’s choice before recording the instant.
- Calculate the confirmation deadline from the captured receipt instant, then compare instants.
- Use fixed clocks and transition dates to test the boundaries that ordinary dates miss.
