import { describe, expect, it } from "vitest";
import { createRedactor, NO_REDACTION } from "./redact";

const SECRETS = [
  { handle: "EMAIL_ADDRESS", value: "john.doe@example.com" },
  { handle: "EMAIL_PASSWORD", value: "S3cr3t-Pa55" },
  { handle: "USER", value: "john.doe" },
];

/** What a stream redactor makes of `pieces`, flushed at the end, and what each push let out. */
function streamed(pieces: string[]) {
  const stream = createRedactor(SECRETS).stream();
  const out = pieces.map((p) => stream.push(p));
  out.push(stream.flush());
  return { text: out.join(""), out };
}

describe("redactor", () => {
  it("replaces exact matches with placeholders, longest first", () => {
    const r = createRedactor(SECRETS);
    expect(r.text("Mail john.doe@example.com, pw S3cr3t-Pa55, user john.doe")).toBe(
      "Mail [secret:EMAIL_ADDRESS], pw [secret:EMAIL_PASSWORD], user [secret:USER]"
    );
    // An email address in any case; anything else only as it is
    expect(r.text("JOHN.DOE@EXAMPLE.COM and John.Doe@Example.com")).toBe("[secret:EMAIL_ADDRESS] and [secret:EMAIL_ADDRESS]");
    expect(r.text("s3cr3t-pa55")).toBe("s3cr3t-pa55");
  });

  it("finds a secret as URLs, HTML and JSON write it", () => {
    const r = createRedactor([...SECRETS, { handle: "QUOTED", value: 'pa"ss/wörd & co' }]);
    expect(r.text("https://x.test/login?login_hint=john.doe%40example.com&next=%2F")).toBe(
      "https://x.test/login?login_hint=[secret:EMAIL_ADDRESS]&next=%2F"
    );
    expect(r.text("mailto:JOHN.DOE%40EXAMPLE.COM, john.doe%40example.com")).toBe("mailto:[secret:EMAIL_ADDRESS], [secret:EMAIL_ADDRESS]");
    expect(r.text("<a>john.doe&#64;example.com</a> john.doe&#x40;example.com")).toBe("<a>[secret:EMAIL_ADDRESS]</a> [secret:EMAIL_ADDRESS]");
    expect(r.text('{"p":"pa\\"ss\\/w\\u00f6rd & co"} {"p":"pa\\"ss/wörd & co"}')).toBe('{"p":"[secret:QUOTED]"} {"p":"[secret:QUOTED]"}');
    expect(r.text("q=pa%22ss%2Fw%C3%B6rd+%26+co pa&quot;ss/wörd &amp; co")).toBe("q=[secret:QUOTED] [secret:QUOTED]");
  });

  it("decodes runs with percent escapes, such as URLs, and redacts only the parts with a secret", () => {
    const r = createRedactor(SECRETS);
    // Encoded twice
    expect(r.text("see https://x.test/u?e=john.doe%2540example.com&lang=en%2Dgb ok")).toBe("see https://x.test/u?e=[secret:EMAIL_ADDRESS]&lang=en%2Dgb ok");
    // Encoded in a way no form lists: every character
    expect(r.text("p=%53%33%63%72%33%74%2D%50%61%35%35")).toBe("p=[secret:EMAIL_PASSWORD]");
    expect(r.text("https://x.test/a%20b?c=d")).toBe("https://x.test/a%20b?c=d");
  });

  it("never replaces a placeholder again, also with a secret it contains", () => {
    const r = createRedactor([
      { handle: "E", value: "e" },
      { handle: "X", value: "secret" },
    ]);
    const once = r.text("see the secret");
    expect(once).toBe("s[secret:E][secret:E] th[secret:E] [secret:X]");
    expect(r.text(once)).toBe(once);
  });

  it("changes nothing without secrets", () => {
    expect(createRedactor([])).toBe(NO_REDACTION);
    expect(NO_REDACTION.text("john.doe")).toBe("john.doe");
  });

  it("takes secrets out of every string of a value, or only the text keys", () => {
    const r = createRedactor(SECRETS);
    expect(r.deep({ url: "https://x.test/?u=john.doe", n: 1, list: ["S3cr3t-Pa55"] })).toEqual({
      url: "https://x.test/?u=[secret:USER]",
      n: 1,
      list: ["[secret:EMAIL_PASSWORD]"],
    });
    const message = { id: "john.doe", content: "hi john.doe", trace: [{ kind: "tool", step: { id: "c1", name: "x", label: "Typed “S3cr3t-Pa55”" } }] };
    expect(r.fields(message)).toEqual({
      id: "john.doe",
      content: "hi [secret:USER]",
      trace: [{ kind: "tool", step: { id: "c1", name: "x", label: "Typed “[secret:EMAIL_PASSWORD]”" } }],
    });
    const date = new Date();
    expect(r.fields({ title: "john.doe", createdAt: date }).createdAt).toBe(date);
  });

  it("streams text at once, holding back only an end that could start a secret", () => {
    const { out, text } = streamed(["Hello, ", "sign in as joh", "n.doe@exa", "mple.com now"]);
    expect(out[0]).toBe("Hello, ");
    expect(out[1]).toBe("sign in as ");
    expect(out[2]).toBe("");
    expect(text).toBe("Hello, sign in as [secret:EMAIL_ADDRESS] now");
  });

  it("lets a shorter secret go once the longer one it starts cannot follow", () => {
    expect(streamed(["user john.d", "oe!"]).text).toBe("user [secret:USER]!");
    expect(streamed(["user john.doe", "@exam", "ple.org"]).text).toBe("user [secret:USER]@example.org");
  });

  it("lets out what was held at the end", () => {
    expect(streamed(["the pass is S3cr3t"]).text).toBe("the pass is S3cr3t");
    expect(streamed(["S3", "cr3t", "-Pa", "55"]).text).toBe("[secret:EMAIL_PASSWORD]");
  });

  it("streams an email address in any case, and in its encoded forms", () => {
    expect(streamed(["Mail JOHN.DOE@exa", "MPLE.com now"]).text).toBe("Mail [secret:EMAIL_ADDRESS] now");
    expect(streamed(["?hint=john.doe%4", "0example.com"]).text).toBe("?hint=[secret:EMAIL_ADDRESS]");
  });

  it("finds secrets that repeat their own start", () => {
    const stream = createRedactor([{ handle: "A", value: "aab" }]).stream();
    expect(stream.push("aaa") + stream.push("ab") + stream.flush()).toBe("aa[secret:A]");
  });
});
