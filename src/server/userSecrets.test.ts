import crypto from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { newUser } from "@/test/db";
import { toolGuidance } from "@/server/tools/guidance";
import { toolsFor } from "@/server/tools/policy";
import {
  chatSecrets,
  createSecret,
  deleteSecret,
  handleError,
  listSecrets,
  ownSecretIds,
  updateSecret,
  userRedactor,
  valueError,
} from "./userSecrets";

beforeAll(() => {
  process.env.SECRETS_KEY ??= crypto.randomBytes(32).toString("base64");
});

describe("user secrets", () => {
  it("stores values encrypted, lists them without values, and changes and deletes them", async () => {
    const userId = await newUser();
    const email = await createSecret(userId, { handle: "EMAIL_ADDRESS", description: "Login for example.com", value: "john.doe@example.com" });
    await createSecret(userId, { handle: "EMAIL_PASSWORD", description: "", value: " pass word " });

    const rows = await prisma.userSecret.findMany({ where: { userId } });
    expect(rows.every((r) => !r.valueEncrypted.includes("john") && !r.valueEncrypted.includes("pass"))).toBe(true);
    const listed = await listSecrets(userId);
    expect(listed.map((s) => s.handle)).toEqual(["EMAIL_ADDRESS", "EMAIL_PASSWORD"]);
    expect(JSON.stringify(listed)).not.toContain("john.doe@example.com");

    await updateSecret(userId, email.id, { value: "jane@example.com" });
    // Kept exactly as given, spaces included
    expect((await chatSecrets(userId, null)).all).toEqual([
      { handle: "EMAIL_ADDRESS", value: "jane@example.com" },
      { handle: "EMAIL_PASSWORD", value: " pass word " },
    ]);
    // Another user cannot change or delete it
    const other = await newUser();
    expect(await updateSecret(other, email.id, { description: "x" })).toBeNull();
    expect(await deleteSecret(other, email.id)).toBe(false);
    expect(await deleteSecret(userId, email.id)).toBe(true);
    expect((await listSecrets(userId)).map((s) => s.handle)).toEqual(["EMAIL_PASSWORD"]);
  });

  it("gives an agent only the secrets it may use, and redacts all of them", async () => {
    const userId = await newUser();
    const a = await createSecret(userId, { handle: "A", description: "Site A login", value: "alpha-1" });
    await createSecret(userId, { handle: "B", description: "", value: "beta-2" });
    const other = await createSecret(await newUser(), { handle: "C", description: "", value: "gamma" });

    expect(await ownSecretIds(userId, [a.id, other.id, "nope"])).toEqual([a.id]);
    const secrets = await chatSecrets(userId, [a.id, other.id]);
    expect(secrets.allowed).toEqual([{ handle: "A", description: "Site A login", value: "alpha-1" }]);
    expect(secrets.redactor.text("alpha-1 beta-2 gamma")).toBe("[secret:A] [secret:B] gamma");
    expect((await userRedactor(userId)).text("beta-2")).toBe("[secret:B]");
    expect((await chatSecrets(await newUser(), [a.id])).redactor.active).toBe(false);
  });

  it("checks handles and values", () => {
    expect(handleError("EMAIL_PASSWORD")).toBeNull();
    expect(handleError("")).toMatch(/required/);
    expect(handleError("1ABC")).toMatch(/letters, digits and underscores/);
    expect(handleError("A-B")).toMatch(/letters, digits and underscores/);
    expect(valueError("x")).toBeNull();
    expect(valueError("")).toMatch(/required/);
  });
});

describe("load_secret", () => {
  it("comes with the browser when the agent may use secrets", () => {
    const names = (secrets: boolean, tools = ["browser"]) => toolsFor({ tools }, ["tools"], secrets).map((t) => t.name);
    expect(names(true)).toContain("load_secret");
    expect(names(false)).not.toContain("load_secret");
    expect(names(true, ["web_search"])).not.toContain("load_secret");
  });

  it("tells the agent the handles and what each is for, never the values", () => {
    const tools = toolsFor({ tools: ["browser"] }, ["tools"], true);
    const guidance = toolGuidance(tools, 7, [{ handle: "EMAIL_PASSWORD", description: "The password for\nexample.com" }]);
    expect(guidance).toContain("load_secret");
    expect(guidance).toContain("[secret:HANDLE]");
    expect(guidance).toContain("  - EMAIL_PASSWORD: The password for example.com");
  });
});
