# Numbers, Math and BigDecimal

At checkout, three items costing `0.10` each should add up to `0.30`. Put those prices in Java `double` variables, though, and `0.10 + 0.10 + 0.10` prints `0.30000000000000004`. The difference is tiny, but it matters when you compare an order total with a payment amount.

Switching to whole numbers fixes that particular calculation: three items at `10` cents cost `30` cents. Then the business asks you to split a `10.00` refund among three recipients. Whole cents cannot express equal shares, and paying `3.33` three times leaves a cent unassigned.

The cart also computes an estimated delivery distance. A tiny approximation there is fine; sending the wrong number of cents to a payment provider is not. These calculations belong in the same application, but they do not need the same kind of number.

The fix is to decide what each number represents before choosing its type. Use whole numbers for counts, binary floating point for measurements that tolerate approximation, and decimal arithmetic for prices entered as decimal text. Then decide where your business rules permit rounding and who gets any remainder.

**`BigDecimal` is an immutable Java type that represents a decimal number as an integer and a scale, and lets you specify how to round results that cannot be represented exactly at the required precision.**

## Pick the Representation First

A **representation** is how a value is stored, including which values fit and which do not. An `int` or `long` stores an exact whole number within a fixed range. Use `int` for bounded counts, and `long` when counts or whole-unit totals can exceed that range. A wider type gives you more room, not immunity from overflow: an operation **overflows** when its mathematical result does not fit in the chosen type.

A `double` is a **binary floating-point** number: it stores significant digits in base two and an exponent that moves the binary point. This gives it a wide range, but not every decimal fraction has an exact binary representation. Use it for values such as a measured distance, where you can state how much error is acceptable. A `float` uses the same idea with fewer significant digits; use it when an API or storage format calls for it, not as a workaround for decimal arithmetic.

A `BigDecimal` stores an **unscaled value**, which is a signed whole number, and a **scale**, which says how many powers of ten to divide that integer by. For `12.30`, the unscaled value is `1230` and the scale is `2`: `1230 × 10⁻²`. A scale can also be negative. An unscaled value of `12` with a scale of `-2` represents `1200`. **Precision** is the number of decimal digits in the unscaled value: `12.30` has precision `4`, not `2`.

```mermaid
flowchart TD
    A["What does the value mean?"]
    B["Whole count or cents"]
    C["Approximate measurement"]
    D["Decimal amount or rate"]
    E["int or long"]
    F["double"]
    G["BigDecimal"]
    A --> B
    A --> C
    A --> D
    B --> E
    C --> F
    D --> G
```
1. Start at **What does the value mean?** Choose based on the unit and the error the application can accept, not on how the number looks on screen.
2. For **Whole count or cents**, choose **int or long**. Both store exact integers; choose the range and check operations that could exceed it.
3. For **Approximate measurement**, choose **double**. A measured distance can tolerate small representation errors if the application uses an appropriate tolerance.
4. For **Decimal amount or rate**, choose **BigDecimal** when decimal digits must survive arithmetic. A discount rate of `0.075` stays exactly `0.075` until you apply a rounding rule to a result.

The type of the operands controls the arithmetic. In particular, assigning an `int` result to a `double` does not make the operation that produced it floating point. If the operands are both `int`, division drops the fractional part first. The same timing matters for multiplication: a `long` variable cannot repair an `int` product that already overflowed.

```java
package com.example.numbers;

public final class OperandTypes {
    public static void main(String[] args) {
        int refundCents = 1_000;
        int recipients = 3;

        double tooLate = refundCents / recipients; // Integer division happens first.
        double estimate = (double) refundCents / recipients; // Widen before dividing.
        int remainder = refundCents % recipients;

        System.out.println(tooLate);   // 333.0
        System.out.println(estimate);  // 333.3333333333333
        System.out.println(remainder); // 1
    }
}
```

The integer quotient is useful here: each recipient gets at least `333` cents. The remainder is also useful: the application must give one extra cent to somebody or keep it unallocated according to an explicit rule. The `double` estimate explains the size of a share; it does not settle the refund.

**Key points**
- Choose a type by unit, range, and acceptable error.
- `int` and `long` are exact within range; `double` trades exact decimal representation for range and speed.
- The operands determine the operation before Java assigns the result.

## Write the Arithmetic With the Rule in View

The JDK's `Math` class gives you operations such as `Math.min`, `Math.max`, and `Math.sqrt`. It also gives you checked integer arithmetic: `Math.addExact` and `Math.multiplyExact` throw `ArithmeticException` instead of returning a wrapped result. Use those methods when exceeding the numeric range means the operation failed.

```java
package com.example.numbers;

public final class CheckedCartMath {
    public static void main(String[] args) {
        int unitCents = 1_500_000_000;
        int quantity = 2;

        long wrongTotal = unitCents * quantity; // The int product wraps first.
        long total = Math.multiplyExact((long) unitCents, quantity); // Check the long product.
        long payable = Math.addExact(total, 500L);

        System.out.println(wrongTotal); // -1294967296
        System.out.println(payable);    // 3000000500
        System.out.println(Math.min(quantity, 10)); // 2
        System.out.println(Math.sqrt(25.0));          // 5.0
    }
}
```

For decimal arithmetic, use `new BigDecimal(String)` when the source is decimal text. If you already have whole cents, `BigDecimal.valueOf(cents, 2)` supplies the unscaled value and scale directly. If a `double` is all you have, `BigDecimal.valueOf(double)` uses the decimal text returned by `Double.toString`. That can be useful when an API gives you a `double`, but it cannot recover digits already lost or undo arithmetic already performed. By contrast, `new BigDecimal(double)` captures the exact value of the binary floating-point input, which is usually not the decimal amount you wanted.

```java
package com.example.numbers;

import java.math.BigDecimal;

public final class DecimalInputs {
    public static void main(String[] args) {
        BigDecimal wrongForAPrice = new BigDecimal(0.1); // Captures the binary value exactly.
        BigDecimal fromText = new BigDecimal("0.10"); // Preserves the decimal and its scale.
        BigDecimal fromCents = BigDecimal.valueOf(10L, 2);
        BigDecimal fromDoubleSum = BigDecimal.valueOf(0.1 + 0.2);

        System.out.println(wrongForAPrice.equals(fromText)); // false
        System.out.println(fromText.equals(fromCents));      // true
        System.out.println(fromDoubleSum);                   // 0.30000000000000004
    }
}
```

A **rounding mode** says what to do when you discard digits. `HALF_UP` chooses the nearest result and breaks ties away from zero. `HALF_EVEN` also chooses the nearest result, but breaks ties by making the last retained digit even. Neither is inherently right for checkout: use the rule your system has agreed to, and apply it to the amount that rule governs.

Suppose this checkout rounds the discount once, after applying the rate to the subtotal. A `0.30` subtotal at `0.075` yields an exact discount of `0.02250`, then a posted discount of `0.02`. Rounding each item's discount first would instead produce `0.01` per item and a total discount of `0.03`. The difference comes from *where* you round, even when both paths use the same mode.

```mermaid
flowchart LR
    A["Price 0.10 and quantity 3"]
    B["Subtotal 0.30"]
    C["Exact discount 0.02250"]
    D["Posted discount 0.02"]
    E["Payable 0.28"]
    A --> B
    B --> C
    C --> D
    D --> E
```
1. **Price 0.10 and quantity 3** are the inputs. Read the price as decimal text and keep the quantity as a whole number.
2. Multiply the inputs to get **Subtotal 0.30**, without discarding digits.
3. Multiply the subtotal by the rate `0.075` to get **Exact discount 0.02250**. The extra digits matter when deciding how to round.
4. Apply the checkout rule, scale `2` with `HALF_UP`, to get **Posted discount 0.02**. This is the amount the customer sees as the discount.
5. Subtract the posted discount from the subtotal to get **Payable 0.28**. The displayed values now reconcile.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.math.RoundingMode;

public final class DiscountCalculation {
    public static void main(String[] args) {
        BigDecimal unitPrice = new BigDecimal("0.10");
        BigDecimal quantity = BigDecimal.valueOf(3);
        BigDecimal rate = new BigDecimal("0.075");
        BigDecimal subtotal = unitPrice.multiply(quantity);

        BigDecimal roundedPerItem = unitPrice.multiply(rate)
                .setScale(2, RoundingMode.HALF_UP)
                .multiply(quantity); // Wrong when the rule rounds the cart discount.
        BigDecimal postedDiscount = subtotal.multiply(rate)
                .setScale(2, RoundingMode.HALF_UP); // Round once at the specified step.
        BigDecimal payable = subtotal.subtract(postedDiscount);

        System.out.println(roundedPerItem); // 0.03
        System.out.println(postedDiscount); // 0.02
        System.out.println(payable);        // 0.28
    }
}
```

`setScale` specifies how many decimal places to retain when the scale is nonnegative. A `MathContext`, by contrast, specifies precision in **significant digits**, the digits from the first nonzero digit onward, and a rounding mode for an operation. Rounding `123.456` to scale `2` gives `123.46`; rounding it to precision `2` with `HALF_UP` gives a value of `120`. Use `setScale` for a fixed decimal place and `MathContext` when the calculation calls for a significant-digit budget.

**Key points**
- Widen before the operation; use `Math.*Exact` when overflow must fail.
- Construct exact decimals from text or whole units, not from binary floating-point results.
- Specify both the rounding rule and the operation where it applies.

## Under the Hood

Consider the call `subtotal.multiply(rate).setScale(2, RoundingMode.HALF_UP)`. There is no conversion to binary floating point and no shared decimal engine receiving work. The program calls ordinary JDK methods on its current thread. To see what those methods do, follow the values from input to result.

Before the program runs, `javac` compiles the source into **bytecode**, the instructions the Java Virtual Machine (JVM) executes. For multiplication performed at run time, `javac` emits `imul` for `int` and `lmul` for `long`. Those instructions keep the low 32 or 64 bits of the mathematical product and do not signal overflow. This is why an `int` multiplication can wrap before its result is widened to `long`. A checked operation such as `Math.multiplyExact` instead throws when the result does not fit.

Run-time addition of two `double` values uses `dadd`. If you write `0.10 + 0.10 + 0.10` directly, `javac` evaluates that constant expression at compile time and emits the result rather than two `dadd` instructions. A binary64 `double` has 53 bits of significand precision for normal numbers, including the leading bit that does not need to be stored explicitly. The **significand** holds the meaningful binary digits. The decimal literal `0.1` is rounded to the nearest representable `double` before addition. Each addition can introduce another rounding step, whether it happens at compile time or run time. Printing formats the result; it does not cause the arithmetic error.

For the decimal expression, the compiler emits method calls instead of a dedicated decimal multiplication instruction. At startup there is no application-wide decimal scale or rounding policy to configure. When execution reaches `new BigDecimal("0.075")`, the `BigDecimal` constructor parses the characters into an unscaled value of `75` and a scale of `3`. Changing that text to `"0.0750"` changes the representation to `750` and scale `4`, even though the numerical value stays the same.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant B as BigDecimal
    C->>B: Construct subtotal from "0.30"
    B-->>C: Subtotal with unscaled value 30 and scale 2
    C->>B: Construct rate from "0.075"
    B-->>C: Rate with unscaled value 75 and scale 3
    C->>B: Call multiply(rate) on subtotal
    B-->>C: Product with unscaled value 2250 and scale 5
    C->>B: Call setScale(2, HALF_UP) on product
    B-->>C: Posted discount with unscaled value 2 and scale 2
```
1. **Checkout** evaluates `new BigDecimal("0.30")` to obtain the subtotal, with unscaled value `30` and scale `2`.
2. **Checkout** separately evaluates `new BigDecimal("0.075")` to obtain the rate, with unscaled value `75` and scale `3`. Neither expression converts its input to binary floating point.
3. **Checkout** calls `multiply` on the subtotal and passes the rate as the argument. This overload requests an exact product.
4. **BigDecimal** returns an unscaled value of `2250` at scale `5`. Multiplying `30 × 75` gives `2250`, and multiplying the powers of ten adds the scales: `2 + 3`.
5. **Checkout** calls `setScale` with `2` and `HALF_UP`. This is where the application permits digits to be discarded.
6. **BigDecimal** returns an unscaled value of `2` at scale `2`. Reducing the scale divides `2250` by `1000`; the remainder `250` is below the halfway point `500`, so the quotient stays `2`. Neither input is modified.

The JDK implementation can keep many unscaled values in a compact `long`. When an unscaled value cannot use that representation, the implementation uses `BigInteger`, the JDK's arbitrary-precision integer type. A large `BigInteger` keeps its magnitude in an array of 32-bit words and its sign separately. The compact form keeps routine small-amount arithmetic from requiring a large-integer representation for every value. Larger values and scale adjustments can require more integer work and temporary objects.

Other decimal operations have their own scale rules. Exact addition and subtraction align the operands to the larger scale before operating on their unscaled integers. For example, `1.2 + 0.03` is `120 + 3` in hundredths. Exact multiplication adds scales instead, as the diagram shows. Those rules explain why two correct calculations can produce values with more decimal places than their inputs.

Division cannot always work this way. A rational result has a terminating decimal expansion only if its denominator, after reducing the fraction, has no prime factors other than `2` and `5`. So `1 / 8` is `0.125`, but `1 / 3` has no exact finite `BigDecimal` result. The one-argument `divide` overload throws `ArithmeticException` in the second case. The overload that takes a scale and a rounding mode can return `0.33` because it has permission to discard digits. The exact overload refuses to silently choose that policy for you.

### See It Yourself

Put this program in `src/com/example/numbers/NumberTrace.java`. Compile with `javac -g -d out src/com/example/numbers/NumberTrace.java`, then inspect the bytecode with `javap -c -classpath out com.example.numbers.NumberTrace`. Run it with `java -cp out com.example.numbers.NumberTrace`.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.math.RoundingMode;

public final class NumberTrace {
    static int primitiveProduct(int amount, int quantity) {
        return amount * quantity;
    }

    static double floatingSum(double left, double right) {
        return left + right;
    }

    public static void main(String[] args) {
        BigDecimal subtotal = new BigDecimal("0.30");
        BigDecimal rate = new BigDecimal("0.075");
        BigDecimal exact = subtotal.multiply(rate);
        BigDecimal posted = exact.setScale(2, RoundingMode.HALF_UP);

        System.out.printf("%s: unscaled=%s scale=%d%n",
                exact.toPlainString(), exact.unscaledValue(), exact.scale());
        System.out.printf("%s: unscaled=%s scale=%d%n",
                posted.toPlainString(), posted.unscaledValue(), posted.scale());
    }
}
```

Look for `imul` in `primitiveProduct` and `dadd` in `floatingSum`. In `main`, look for `invokevirtual` calls to `BigDecimal.multiply` and `BigDecimal.setScale`. The program prints `0.02250: unscaled=2250 scale=5` and `0.02: unscaled=2 scale=2`. To watch the transition in a debugger, break on the `setScale` line and inspect `exact.unscaledValue()` and `exact.scale()`, then step over and inspect the same methods on `posted`.

**Key points**
- Primitive arithmetic uses JVM instructions; `BigDecimal` arithmetic uses JDK methods.
- Exact decimal multiplication multiplies the unscaled integers and adds their scales.
- Decimal division needs an explicit rounding rule when the result does not terminate.

## Keep Numeric Rules at the Boundary

A **boundary** is where data enters or leaves your calculation: a request, a file, a database column, or a payment provider. Validate size and units there. If a request field means cents, require a whole number within your supported range. If it means an amount with two decimal places, decide whether an input like `12.300` is acceptable as the same amount or must be rejected for having an extra written digit. Those are different contracts.

In this checkout, trailing zeros are acceptable, but a fraction of a cent is not. `setScale(2, RoundingMode.UNNECESSARY)` changes the representation to two decimal places and throws if doing so would discard nonzero digits. It accepts `12.300` as `12.30` and rejects `12.301`. Shift the decimal point two places to the right with `movePointRight(2)` to express the amount in whole cents, then call `longValueExact()` to check that the cent count fits in a `long`.

```mermaid
flowchart TD
    A["Incoming decimal text"]
    B{"Within input limits?"}
    C["Parse decimal"]
    D{"Exact in whole cents?"}
    E["Reject invalid amount"]
    F{"Fits in long?"}
    G["Return whole cents"]
    A --> B
    B -->|"No"| E
    B -->|"Yes"| C
    C -->|"Malformed"| E
    C -->|"Valid"| D
    D -->|"No"| E
    D -->|"Yes"| F
    F -->|"No"| E
    F -->|"Yes"| G
```
1. **Incoming decimal text** reaches **Within input limits?** Check length and the allowed notation before parsing or changing the scale.
2. A **No** goes to **Reject invalid amount** without running decimal arithmetic. A **Yes** goes to **Parse decimal**.
3. **Parse decimal** constructs the `BigDecimal`. A **Malformed** value goes to **Reject invalid amount**; a **Valid** value moves to **Exact in whole cents?**.
4. **Exact in whole cents?** checks that setting scale `2` would not lose value. A **No** rejects the amount; a **Yes** proceeds to **Fits in long?**.
5. **Fits in long?** checks the range of the unscaled integer at scale `2`. A **No** rejects the amount; a **Yes** reaches **Return whole cents**, with no silent rounding or overflow.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.regex.Pattern;

public final class CentsBoundary {
    private static final Pattern DECIMAL_TEXT =
            Pattern.compile("[+-]?[0-9]+(?:\\.[0-9]+)?");

    private CentsBoundary() {
    }

    public static long parseCents(String text) {
        if (text == null || text.length() > 24 || !DECIMAL_TEXT.matcher(text).matches()) {
            throw new IllegalArgumentException("Expected a bounded plain decimal amount");
        }

        BigDecimal decimal;
        try {
            decimal = new BigDecimal(text);
        } catch (NumberFormatException exception) {
            throw new IllegalArgumentException("Malformed decimal amount", exception);
        }
        try {
            BigDecimal amount = decimal.setScale(2, RoundingMode.UNNECESSARY);
            return amount.movePointRight(2).longValueExact(); // Reject overflow.
        } catch (ArithmeticException exception) {
            throw new IllegalArgumentException("Amount must fit in whole cents", exception);
        }
    }

    public static void main(String[] args) {
        BigDecimal fractionalCents = new BigDecimal("12.301").movePointRight(2);
        System.out.println(fractionalCents.longValue()); // Wrong here: silently prints 1230.
        System.out.println(parseCents("12.300"));        // 1230
    }
}
```

The length limit and plain-decimal syntax are choices for this interface, not limits of `BigDecimal`. Exponent notation is valid for `BigDecimal`, but even short text with a large exponent can imply a huge scale change or a very long plain-text rendering. A busy service that accepts unbounded digits or exponent values can spend CPU time and memory on a handful of requests. Bound the inputs before alignment, rescaling, or formatting. Also check domain rules separately: a valid negative amount may be allowed for a refund adjustment and forbidden for a sale price.

There is another boundary between numeric values and their use as keys. `BigDecimal.equals` compares both value and scale; `compareTo` compares numerical value. Thus `2.0` and `2.00` compare as numerically equal but are not equal according to `equals`. A `HashMap` uses `hashCode` and `equals` to match keys. If it should treat both forms as one price, convert to an agreed representation *before* inserting or looking up a key.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.HashMap;
import java.util.Map;

public final class DecimalKeys {
    public static void main(String[] args) {
        BigDecimal stored = new BigDecimal("2.00");
        BigDecimal incoming = new BigDecimal("2.0");
        Map<BigDecimal, String> prices = new HashMap<>();
        prices.put(stored, "standard");

        System.out.println(stored.compareTo(incoming) == 0); // true: same numerical value.
        System.out.println(prices.get(incoming));           // null: scale differs.
        System.out.println(prices.get(incoming.setScale(2, RoundingMode.UNNECESSARY)));
        // Prints standard because both keys now use the agreed scale.
    }
}
```

For counts or cents in a hot loop, bounded primitive arithmetic avoids the decimal objects and scale adjustments that may otherwise add allocation and CPU work under load. For currency conversion or percentage discounts, keeping cents alone may force you to invent a second fixed unit and implement intermediate rounding yourself. Prefer the representation that makes the rule apparent, and measure the real workload before trading clarity for speed.

**Key points**
- Bound numeric text before parsing or performing scale-changing operations.
- Use exact conversion methods when truncation or overflow must fail.
- Normalize scale where hash-based lookups should treat equal amounts as the same key.

## What BigDecimal Is NOT

```mermaid
flowchart TD
    A["BigDecimal value"]
    B["Currency is a separate field"]
    C["Division needs a policy"]
    D["Measurements still have error"]
    A --> B
    A --> C
    A --> D
```
1. A **BigDecimal value** represents a number, not the business rules for that number.
2. **Currency is a separate field** means the program must track the unit and prevent arithmetic across incompatible units.
3. **Division needs a policy** means the program must say what to do when a quotient cannot be expressed at the required scale.
4. **Measurements still have error** means storing more decimal digits does not make a sensor reading more accurate.

### Not a money type

`BigDecimal` does not distinguish `12.30 USD` from `12.30 JPY`. `Currency` identifies a currency, but it does not check whether two amounts may be added or decide how your payment provider wants them rounded. Keep the amount and its currency together when values can cross currency boundaries. Validate the unit before adding, and make conversion an explicit operation with a rate and a rounding rule.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.util.Currency;
import java.util.Objects;

public record CurrencyAmount(BigDecimal amount, Currency currency) {
    public CurrencyAmount {
        Objects.requireNonNull(amount);
        Objects.requireNonNull(currency);
    }

    public CurrencyAmount add(CurrencyAmount other) {
        if (!currency.equals(other.currency())) { // Reject mixed units before adding.
            throw new IllegalArgumentException("Cannot add amounts in different currencies");
        }
        return new CurrencyAmount(amount.add(other.amount()), currency);
    }
}
```

### Not permission to ignore remainders

A rounded quotient is not necessarily a complete allocation. Dividing `10.00` by `3` with scale `2` and `HALF_UP` gives `3.33`. Multiplying that result back by `3` gives `9.99`. If the original amount must be conserved, compute a whole-cent quotient and distribute the remainder according to a stable rule. Do not silently write off the difference.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.math.RoundingMode;

public final class DecimalQuotients {
    public static void main(String[] args) {
        BigDecimal refund = new BigDecimal("10.00");
        BigDecimal recipients = BigDecimal.valueOf(3);
        try {
            System.out.println(refund.divide(recipients)); // Cannot return an exact decimal.
        } catch (ArithmeticException exception) {
            System.out.println("The quotient does not terminate");
        }

        BigDecimal displayShare = refund.divide(recipients, 2, RoundingMode.HALF_UP);
        System.out.println(displayShare);                      // 3.33
        System.out.println(displayShare.multiply(recipients)); // 9.99, not a full allocation.
    }
}
```

### Not automatically better for measurements

A delivery estimate derived from approximate coordinates does not become exact when converted to `BigDecimal`. Keep the computation in `double` if the inputs are approximate and the implementation's error is within budget. When comparing a measured result with an expected value, choose a **tolerance**, the largest absolute difference you accept in the measurement's unit. For a delivery product test, a tolerance of `0.001` kilometres means one metre. It is not a universal constant for floating-point comparisons, and it is not a rule for validating payments.

```java
package com.example.numbers;

public final class DistanceCheck {
    public static boolean matchesEstimate(double measuredKm, double expectedKm) {
        if (!Double.isFinite(measuredKm) || !Double.isFinite(expectedKm)) {
            return false;
        }
        return Math.abs(measuredKm - expectedKm) <= 0.001; // One metre for this check.
    }
}
```

**Key points**
- `BigDecimal` does not know the currency or the rules attached to an amount.
- A rounded division result does not tell you who gets the remaining cents.
- More stored digits do not improve the accuracy of an approximate input.

## Putting It All Together

Suppose this checkout accepts amounts in a single two-decimal currency. It receives the unit price as text, counts items as integers, and posts the discount after calculating it on the subtotal. At the payment boundary it sends exact whole cents. At the refund boundary it receives a nonnegative cent amount and an ordered list of recipients. The order is part of the business rule: the earliest recipients get the extra cents.

```mermaid
flowchart TD
    A["Price text and quantity"]
    B["Exact subtotal and discount"]
    C["Round the discount once"]
    D["Convert payable to cents"]
    E["Refund cents and recipient count"]
    F["Divide into base and remainder"]
    G["Assign extra cents in order"]
    A --> B
    B --> C
    C --> D
    E --> F
    F --> G
```
1. **Price text and quantity** enter checkout. Validate the price as a whole-cent amount and the quantity as a nonnegative count.
2. Calculate **Exact subtotal and discount** with `BigDecimal`. A cent-based price does not mean the unrounded discount has to fit in cents.
3. **Round the discount once** to two decimal places with `HALF_UP`, as this checkout's rule requires.
4. Subtract the rounded discount and **Convert payable to cents** using an exact conversion. No new rounding decision is needed here.
5. In the separate refund operation, **Refund cents and recipient count** specify what must be distributed and how many people share it.
6. **Divide into base and remainder** using integer division and `%`. The base is everyone's minimum share; the remainder tells you how many extra cents to assign.
7. **Assign extra cents in order**, at most one per recipient. The result preserves the total and makes each share differ from any other by at most one cent.

```java
package com.example.numbers;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Arrays;

public final class CheckoutNumbers {
    private static final BigDecimal DISCOUNT_RATE = new BigDecimal("0.075");
    private static final int MAX_RECIPIENTS = 1_000;

    public static long payableCents(String unitPriceText, int quantity) {
        long unitCents = CentsBoundary.parseCents(unitPriceText);
        if (unitCents < 0 || quantity < 0) {
            throw new IllegalArgumentException("Price and quantity must be nonnegative");
        }

        BigDecimal unitPrice = BigDecimal.valueOf(unitCents, 2);
        BigDecimal subtotal = unitPrice.multiply(BigDecimal.valueOf(quantity));
        BigDecimal discount = subtotal.multiply(DISCOUNT_RATE)
                .setScale(2, RoundingMode.HALF_UP); // Round the subtotal discount once.
        return subtotal.subtract(discount).movePointRight(2).longValueExact();
    }

    public static long[] splitRefund(long refundCents, int recipientCount) {
        if (refundCents < 0 || recipientCount < 1 || recipientCount > MAX_RECIPIENTS) {
            throw new IllegalArgumentException("Invalid refund or recipient count");
        }

        long base = refundCents / recipientCount;
        long remainder = refundCents % recipientCount;
        long[] shares = new long[recipientCount];
        Arrays.fill(shares, base);
        for (int index = 0; index < remainder; index++) {
            shares[index]++; // Earlier recipients receive the leftover cents.
        }
        return shares;
    }

    public static void main(String[] args) {
        System.out.println(payableCents("0.10", 3));               // 28
        System.out.println(Arrays.toString(splitRefund(1_000, 3))); // [334, 333, 333]
    }
}
```

The refund conserves the total because integer division gives `refundCents = base × recipientCount + remainder`. With nonnegative inputs the remainder is smaller than the recipient count, so each extra cent goes to a different array entry. The recipient limit is an example of an operational constraint: the method must not allocate an array proportional to an unrestricted request value.

Check the boundaries as well as the happy path. A price of `0.10` and quantity `3` should produce `28` payable cents. A price of `0.101` should be rejected, not rounded on input. A `1_000`-cent split across three recipients should sum to `1_000`, not `999`. Check a tie too: with the `0.075` rate, a subtotal of `0.60` yields an exact `0.045` discount, which posts as `0.05` under `HALF_UP`. That test protects the business decision, not just the arithmetic.

**Key points**
- Carry exact decimal values through intermediate steps and round only where the rule calls for it.
- Convert to whole units exactly when handing amounts to a cent-based interface.
- Allocate remainders explicitly so that the parts add up to the original total.
