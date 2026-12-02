# Text Blocks and var

A backend engineer is asked to add a filtered query to a small reporting service. The existing method builds SQL from fifteen string fragments joined with `+`, each ending in an explicit `\n`. A reviewer reads it twice and misses that one fragment has no `\n`, so `FROM customers` and `WHERE status = ?` run together as `FROM customersWHERE status = ?`. Java still compiles the `String`, but the database rejects the malformed SQL when it parses the statement, regardless of how many rows the table contains.

The rewrite takes four minutes. The same text is pasted between triple quotes, indentation and all. The diff replaces the fifteen concatenated fragments with one text block whose lines read as plain SQL. What the developer sees on screen is the query, not an encoding of the query.

A week later the same engineer writes `Map<CustomerId, List<InvoiceLine>> byCustomer = new HashMap<>();` for the third time in one class. The left side names the `Map` interface and supplies the type arguments; the right side names `HashMap` and uses the diamond. Writing `var byCustomer = new HashMap<CustomerId, List<InvoiceLine>>();` puts the type arguments on the right and gives the variable the more specific static type `HashMap<CustomerId, List<InvoiceLine>>`. The variable is still typed, still checked, still safe.

Both features can surprise you without a compiler error. A text block strips incidental indentation and ordinary trailing white space from source lines. An initializer such as `new ArrayList<>()` gives `var` no constraint on the list's element type, so it can infer `ArrayList<Object>` where you intended a list of a specific type.

A text block is a string literal written across several source lines, whose value the compiler fixes by normalising line endings, removing incidental indentation, stripping trailing white space and interpreting escape sequences. `var` is a contextual keyword that requests type inference in permitted declarations. In an ordinary local declaration, the initializer provides the type information. **A text block produces an ordinary `String` literal, and `var` is resolved at compile time. Neither requires special bytecode, but changing a literal's value or inferring a different static type can change program behavior.**

## The Problem and the Two Core Ideas

An ordinary string literal cannot span physical source lines. Escapes such as `\n`, `\"` and `\\` represent a line feed, a double quote and a backslash. A concatenation that is a constant expression is folded rather than assembled from fragments at run time. For a nonconstant concatenation, Java 25 `javac` normally emits `invokedynamic` linked through `StringConcatFactory`.

A text block separates the two questions. The developer types the text in the shape it should have, inside delimiters, and the compiler answers a second question: which part of that indentation is formatting for the source file, and which part belongs to the value. The answer is defined by the language, not by taste, and that definition is what makes text blocks predictable in review.

`var` separates a variable's static type from the need to write it in source. The diamond in `new ArrayList<>()` also omits the spelling of type arguments, but those arguments are still inferred. An explicit variable type can constrain that inference; `var` does not supply a target type. The class file encodes type information where needed, not the source spelling of the declaration.

The two features share a property that matters for the rest of the lesson: both evaporate at compile time. There is no `TextBlock` object at run time and no `var` flag in the bytecode. The syntax is processed during compilation, but its effects can surface at run time. A changed string can fail when passed to a parser or formatter, and a changed static type can select a different overload.

```mermaid
flowchart TD
    A["Multi-line text needed"] --> B{"Can the final text be a constant expression?"}
    B -- "yes" --> C["Text block or another constant string expression"]
    B -- "no" --> D["Use a text block for fixed portions if helpful"]
    C --> E["When loaded: CONSTANT_String refers to CONSTANT_Utf8"]
    D --> F["Combine or format runtime values as needed"]
```

1. Start with multi-line text, such as SQL, JSON, HTML or a fixed-width report.
2. Ask whether the final text can be expressed as a compile-time constant.
3. For constant text, use a text block or an equivalent constant expression made from ordinary literals.
4. For dynamic text, a text block can still hold a fixed prefix or format string.
5. When bytecode loads the constant with `ldc` or `ldc_w`, it references a `CONSTANT_String` entry that points to a `CONSTANT_Utf8` entry.
6. Use concatenation, formatting or a builder as appropriate for runtime text. For SQL parameter values, keep the statement text fixed and bind the values separately.

The broken version has no separator between `FROM customers` and `WHERE name`.

```java
package com.example.textblocks;

public class EscapedQuery {
    public static String findByName(String name) {
        return "SELECT id, email, created_at\n"
                + "FROM customers"
                + "WHERE name = '" + name + "'\n"
                + "ORDER BY created_at DESC";
    }
}
```

The text block keeps the shape of the query visible and supplies line breaks without explicit `\n` escapes between clauses. The trailing newline the block produces is removed with `stripTrailing()` because JDBC does not need it.

```java
package com.example.textblocks;

public class CustomerQuery {
    private static final String FIND_BY_NAME = """
            SELECT id, email, created_at
            FROM customers
            WHERE name = ?
            ORDER BY created_at DESC
            """;

    public String sql() {
        var text = FIND_BY_NAME;
        return text.stripTrailing();
    }
}
```

The query uses a `?` placeholder instead of concatenating `name`. The caller must prepare the statement and bind the value, for example with `statement.setString(1, name)`. Binding keeps the name from being interpreted as SQL syntax. The query text is one compile-time string constant. Its `CONSTANT_String` entry references a `CONSTANT_Utf8` entry that contains the processed text.

**Key points**

- Text blocks solve encoding of multi-line text; `var` solves duplication in local declarations.
- Both are compile-time features with no runtime representation.
- Keep parameter binding separate from the text; a text block is not an escape hatch from prepared statements.

## Text Blocks: What the Compiler Keeps and What It Removes

Three rules decide the value of a text block, and reviewers should know all three.

The opening `"""` must be followed by a line terminator, with optional horizontal white space before that terminator. The content starts on the next line and ends at the closing `"""`, which may be on its own line or follow the last content character.

First, CRLF and CR in the content are normalised to LF. Next, the compiler finds the minimum leading white-space count across nonblank content lines, also counting the white space before the closing delimiter if it is on its own line. It strips that common indent from nonblank lines, removes trailing white space and leaves blank lines empty.

Finally, the compiler interprets escapes. This is why `\r` can still produce a carriage return and `\s` can add a trailing space after stripping. Both escapes also work in ordinary string literals; a backslash followed by a physical line terminator is the text-block line-continuation escape.

| Sequence | Result inside a text block |
| --- | --- |
| `\n`, `\t`, `\r` | The usual control characters, interpreted after normalisation |
| `\s` | One space that is not stripped even at the end of a line |
| `\` at end of line | Joins the next line, no newline |
| `\"` | A double quote, needed for `"""` inside the block |
| `\\` | A single backslash |

```mermaid
flowchart TD
    A["Lines between delimiters"] --> B["Line terminators become LF"]
    B --> C["Find minimum indent of nonblank lines; include standalone closing line"]
    C --> D["Strip common indent and trailing white space"]
    D --> E["Interpret escape sequences"]
    E --> F["Value of the String"]
```

1. The first box is the raw source text between the opening delimiter line and the closing delimiter, including the indentation the developer typed.
2. Line terminators are then normalised to a single LF, so CRLF source files and LF source files behave identically.
3. The compiler computes the minimum indentation of the nonblank content lines, also counting the indentation before the closing delimiter if it is on its own line.
4. It strips the common indent from nonblank lines and removes trailing white space, leaving blank lines empty. At this stage `\s` is still escape text, not a space.
5. Escape sequences are interpreted last, which is why `\r` can still produce a carriage return after normalisation.
6. The result is the value of the `String`, and it is what appears in the constant pool.

The escapes in action, including line continuation, which is the one people forget exists:

```java
package com.example.textblocks;

public class EscapeDemo {
    public static void main(String[] args) {
        var note = """
                first line \
                joined to the previous line
                quoted: \"done\"
                """;
        System.out.print(note);
    }
}
```

The value printed by that program is exactly this, with no leading spaces because the least indentation was removed:

```text
first line joined to the previous line
quoted: "done"
```

One consequence surprises people who expect a formatting tool: adjacent constant strings and text blocks joined with `+` are folded by the compiler into one constant. Concatenating two text blocks does not create a `StringBuilder` at run time; it creates one constant-pool entry containing both values back to back, because the whole expression is a constant expression. A nonconstant operand, such as a method call, makes the concatenation a runtime operation. A constant variable such as `final String prefix = "A";` can still participate in folding. Runtime concatenation with `+` need not allocate an explicit `StringBuilder`.

**Key points**

- A closing delimiter on its own line can lower the common indent that is stripped; it cannot raise that indent above the minimum of the nonblank content lines.
- Line endings are normalised to LF and trailing spaces are stripped; `\s` protects a deliberate trailing space.
- Constant concatenation of literals is folded at compile time, so `+` between text blocks costs nothing at run time.

## Under the Hood

Start with what the developer types and follow it into the class file. The path for a text block runs through the scanner, the parser's literal node, the constant pool and finally the `ldc` instruction that loads the value when the class runs.

```mermaid
sequenceDiagram
    participant D as Developer
    participant J as javac
    participant C as Class file
    participant V as JVM
    D->>J: supplies source file
    J->>J: scanner normalizes line endings to LF
    J->>J: scanner strips incidental indentation and trailing white space
    J->>J: scanner interprets escapes and emits a string literal token
    J->>J: parser builds JCLiteral from the processed token
    J->>C: write CONSTANT_String referencing CONSTANT_Utf8
    V->>C: read class-file bytes at class loading
    V->>V: resolve the constant to its interned String before or during the load
    V->>V: ldc or ldc_w pushes the String reference
```

1. The developer saves the source file; `javac` reads it through the scanner in `com.sun.tools.javac.parser.JavaTokenizer`, which recognises the `"""` delimiter and consumes lines until the closing one.
2. The scanner normalises physical line terminators to LF and then strips incidental indentation and trailing white space.
3. The scanner interprets escapes such as `\"` and `\s` and emits a single string literal token containing the processed value.
4. The parser uses the token's processed value to build a `com.sun.tools.javac.tree.JCTree.JCLiteral`.
5. When `javac` emits the value as a loadable string constant, the class file contains a `CONSTANT_String` entry referencing a `CONSTANT_Utf8` entry with the processed content in modified UTF-8. The entries describe the value as a whole, not separate source lines. Source literals folded into a larger constant need not get their own entries.
6. A direct load of the literal uses `ldc` or `ldc_w` to push a reference for the `CONSTANT_String` entry. The constant may already be resolved when the instruction executes; first execution is not a required resolution point.
7. Resolving the string constant reuses the existing interned `String` for that content or establishes one if necessary. HotSpot uses a concurrent string table for interning. The load pushes the resulting canonical reference.
8. Because the instance is shared from the string table, comparing two identical text blocks with `==` returns true, exactly as it does for identical ordinary literals.

Now the `var` path, which never reaches the class file as a marker. Java treats `var` as a contextual keyword in inference positions, not as the name of a type to look up. `int var = 3;` is legal because `var` is allowed as a variable name, but it is not allowed as a class name.

An ordinary `var` declaration must declare one initialized variable, with no brackets after its name. A bare array initializer such as `{1, 2}` and a reference to the variable in its own initializer are illegal. During attribution, `com.sun.tools.javac.comp.Attr` types the initializer without a target type from the declaration. A bare lambda or method reference needs a target type, and an initializer whose type is the null type is rejected. The compiler assigns the initializer's type, after upward projection of any synthetic type variables, to the variable's `com.sun.tools.javac.code.Symbol.VarSymbol`. Generic inference still uses arguments and bounds: `new ArrayList<>()` with no arguments gives `ArrayList<Object>`, `List.of()` gives `List<Object>`, and `List.of("Ana")` gives `List<String>`.

Erasure and code generation treat the variable like any other local of its inferred type. That type can affect which methods the emitted instructions call. If local-variable debug information is emitted, `LocalVariableTable` records the JVM descriptor, which `javap -l` can show. Generic type information, when recorded, uses `LocalVariableTypeTable`. Neither table marks a declaration as having used `var`.

Threads matter in one place. Compilation is single-threaded per compilation unit, so all of the above is one thread. At run time, HotSpot uses a concurrent string table for interning. Do not assume that a string constant load acquires a class-loading lock or that interning is free of contention.

### See It Yourself

Compile the class, then read the class file. `javap` shows the loaded constant and the debug table side by side:

```bash
javac -g -d target/classes src/main/java/com/example/textblocks/CustomerQuery.java
javap -c -l -p -cp target/classes com.example.textblocks.CustomerQuery
```

In the disassembly, the query is loaded once and `LocalVariableTable` shows `text` with descriptor `Ljava/lang/String;`. Run `javap -v -p -cp target/classes com.example.textblocks.CustomerQuery` to see the `String` entry referencing the `Utf8` entry. The stored text contains LF characters; the listing renders them as `\n`.

**Key points**

- The scanner normalises line endings, strips incidental white space and interprets escapes before emitting the token. A loadable string constant uses `CONSTANT_String` and `CONSTANT_Utf8` entries.
- `ldc` or `ldc_w` pushes the interned reference; the JVM need not resolve the entry on that instruction's first execution.
- The inferred type participates in ordinary type checking and code generation. Optional debug metadata can describe the local but does not record `var`.

## Production Concerns and Pitfalls

The first limit is size. A `CONSTANT_Utf8` entry holds at most 65535 bytes in the class file's modified UTF-8 encoding, and a text block does not raise that ceiling. A large HTML template or SQL script can fail compilation with a constant-string size error if the value to be emitted exceeds that byte limit. Move anything near that size into a resource file loaded at startup.

The second is `%`. `String.formatted` treats `%` in its format string as the start of formatter syntax. Some sequences are valid conversions; an invalid one such as `%@` throws `UnknownFormatConversionException`. To emit a literal `%` from the format string, write `%%`.

```java
package com.example.textblocks;

public class LikeQueryBug {
    public static String broken() {
        return """
                SELECT id FROM customers
                WHERE email LIKE '%@example.com'
                """.formatted();   // fails: % followed by @ is not a valid conversion
    }
}
```

The fix is to double the percent sign when the block is a format string, or to avoid `formatted` and bind the literal separately.

```java
package com.example.textblocks;

public class LikeQueryFixed {
    public static String fixed() {
        return """
                SELECT id FROM customers
                WHERE email LIKE '%%@example.com'
                """.formatted();
    }
}
```

A source file saved with CRLF still contributes only LF at each physical line break in a text block. For a protocol that requires CRLF, write `\r` before each physical newline that should contribute the LF. Alternatively, write `\r\n` and suppress the physical newline where necessary to avoid adding an extra LF.

A `var` declaration supplies no target type to its initializer, but generic inference still uses arguments and declared bounds. `new ArrayList<>()` and `List.of()` infer `Object` as their element type here; `List.of("Ana")` infers `String`. An unintended `Object` type argument may only become apparent in a later use.

```mermaid
flowchart TD
    A["Local declaration: var name = initializer"] --> B{"Can the initializer be typed without a target from the declaration?"}
    B -- "no: bare lambda, method reference or array initializer" --> C["Compile-time error"]
    B -- "yes" --> D{"Is the initializer's type the null type?"}
    D -- "yes" --> C
    D -- "no" --> E["Infer local type from expression type, projecting synthetic type variables"]
    E --> F["No-arg ArrayList diamond: ArrayList of Object"]
    E --> G["List.of with a String argument: List of String"]
    E --> H["Other results include primitives, arrays and interface types"]
```

1. For an ordinary `var` local, the compiler determines the initializer's type without evaluating it.
2. A bare lambda, method reference or array initializer cannot be used here without additional type information.
3. A null-typed expression such as bare `null` is rejected; a `String` expression that happens to evaluate to `null` is allowed.
4. For a valid initializer, the local gets the expression type after upward projection of synthetic type variables.
5. The no-argument diamond in `new ArrayList<>()` infers `ArrayList<Object>`; the argument in `List.of("Ana")` constrains inference to `List<String>`.
6. The inferred type need not be a concrete class. For example, `3` gives `int`, and `new int[] {1, 2}` gives `int[]`.

```java
package com.example.varinfer;

import java.util.ArrayList;

public class VarInference {
    public static void main(String[] args) {
        var items = new ArrayList<>();         // ArrayList<Object>, not what you wanted
        items.add("text");

        var counts = new ArrayList<Integer>(); // explicit argument, exact type
        counts.add(1);

        var label = args.length > 0 ? "many" : "none"; // String, both branches agree
        var fallback = args.length > 0 ? "many" : null; // String, null does not decide

        System.out.println(items + " " + counts + " " + label + " " + fallback);
    }
}
```

A reader may need to inspect the initializer or a factory method's signature to find the inferred type. If the factory's declared return type changes to a subtype, recompilation can change the inferred type and the selected overload. Returning a different implementation without changing the declared return type does not do that. Use `var` where the initializer makes the type obvious and short, such as a constructor call with explicit arguments or a stream pipeline whose terminal type is stated, and spell the type where it carries meaning for the reader.

`var` is also legal in enhanced `for` loops, in the initialiser of a basic `for` loop, and in try-with-resources: `try (var in = new FileInputStream(path))` works because the initializer is a constructor call with a type. Lambda parameters can also use `var`; their types come from the target functional interface. The language does not permit `var` for fields, ordinary method parameters, return types or `catch` parameters, even when a field has an initializer.

**Key points**

- One text block is still limited to 65535 bytes of constant-pool UTF-8; large templates belong in resources.
- A block passed to `formatted` needs `%%` for every literal percent sign.
- `var` with a no-argument diamond such as `new ArrayList<>()` gives `Object` as the type argument; spell the type arguments when they matter.

## What Text Blocks and var Are NOT

### A text block is not string interpolation

There is no built-in interpolation inside the delimiters. A `$name` or `{name}` in the content is literal text. You can process the resulting `String` with `String.formatted`, concatenation, `String.replace` or a template library, but none of those operations is performed by the text-block syntax.

### A text block is not a runtime feature

There is no `TextBlock` class, no bytecode instruction and no field in the class file that records that the source used triple quotes. A text block is a spelling that produces a `String`, and once compiled it is indistinguishable from the same `String` built with escapes. That is why reflection and serialisation see nothing different.

### var is not dynamic typing

The variable has a static type fixed at compile time, and every subsequent assignment is checked against it. `var` removes the type name, not the type. Assigning a `double` to a variable inferred as `int` fails to compile, exactly as it would with an explicit declaration. If the local is recorded in `LocalVariableTable`, its descriptor is `I`.

**Key points**

- Text blocks have no built-in placeholder syntax; use a separate formatting or substitution operation if needed.
- A text block leaves no marker in bytecode; it is a `String` like any other.
- `var` is static typing with inference, never a dynamic type.

## Putting It All Together

A report formatter is a good test case because it uses both features for their intended purpose: a text block holds the layout, and `var` holds values whose types are obvious from their initializers.

```java
package com.example.textblocks;

import java.util.Map;
import java.util.stream.Collectors;

public final class ReportBuilder {
    private static final String ROW = """
            | %-12s | %6d |
            """;

    public String render(Map<String, Integer> counts) {
        var rows = counts.entrySet().stream()
                .map(entry -> ROW.formatted(entry.getKey(), entry.getValue()))
                .collect(Collectors.joining());
        var total = counts.values().stream()
                .mapToInt(Integer::intValue)
                .sum();
        var head = """
                +--------------+--------+
                """;
        var tail = """
                +--------------+--------+
                total: %d
                """.formatted(total);
        return head + rows + tail;
    }
}
```

```mermaid
flowchart LR
    A["Map of counts"] --> B["entrySet stream"]
    B --> C["ROW.formatted per entry"]
    C --> D["Collectors.joining"]
    A --> G["Sum map values"]
    G --> H["Format footer with total"]
    D --> E["head plus rows plus tail"]
    H --> E
    I["Header text block"] --> E
    E --> F["Returned report String"]
```

1. The pipeline starts from the map of counts passed into `render`.
2. Its `entrySet` is opened as a stream, because each line needs both the name and the number.
3. Each entry is formatted with `ROW`, the text block that defines one line of the table, using the width specifiers inside it.
4. `Collectors.joining` concatenates the formatted lines into one `String`, preserving each line's newline.
5. The header is loaded from a literal. Row formatting, joining, summing the counts, formatting the footer and concatenating `head + rows + tail` all happen at run time.
6. The method returns the report as a `String`. The formatter specifies minimum field widths, so values longer than those widths can push columns out of alignment.

Two review habits keep both features safe. When you review a text block, check where the closing delimiter sits, check whether any line needs `\s`, check whether any percent sign in a `formatted` format string is intended as literal output and therefore needs `%%`, and check that the string is not a secret that will be readable in the class file. When you review a `var`, check the initializer for a bare diamond, a ternary with mixed branch types, or a factory call without type arguments, and check whether the reader can see the type without scrolling. Treat a rewrite as cosmetic only after checking that it preserves the intended string contents and the relevant static typing, including overload selection.

**Key points**

- Use a text block for shape and `var` for obvious types; both should make the code quieter, not vaguer.
- Review the closing delimiter, `\s`, `%%` and secrecy for blocks; review diamonds, ternaries and factory calls for `var`.
- Neither feature requires a new bytecode instruction, but a rewrite can change the loaded string value or, with a different inferred type, the method the bytecode calls.
