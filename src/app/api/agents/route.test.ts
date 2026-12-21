import { expect, it, vi } from "vitest";
import { newUser } from "@/test/db";
import { GET, PATCH } from "./[id]/route";
import { POST } from "./route";

let currentUser: { id: string };
vi.mock("@/server/auth/session", () => ({ getCurrentUser: async () => currentUser }));

function request(method: string, data: object) {
  return new Request("http://localhost/api/agents", {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
}

async function create(name: string, fields: object = {}) {
  const response = await POST(request("POST", { name, baseModel: "ollama:example", ...fields }));
  expect(response.status).toBe(201);
  return (await response.json()).agent;
}

it("saves only owned subagents, keeps the limit across unrelated edits and lets the user disable delegation", async () => {
  currentUser = { id: await newUser() };
  const foreign = await create("Foreign");
  currentUser = { id: await newUser() };
  const analyst = await create("Analyst");
  expect(analyst).toMatchObject({ subagents: null, maxSubagents: 3 });
  const lead = await create("Lead", { subagents: [analyst.id, foreign.id, "custom"], maxSubagents: 5 });
  expect(lead.subagents).toEqual([analyst.id, "custom"]);
  const ctx = { params: Promise.resolve({ id: lead.id }) };
  const patch = (data: object) => PATCH(request("PATCH", data), ctx);
  expect((await patch({ maxSubagents: -1 })).status).toBe(400);
  expect((await patch({ subagents: [42] })).status).toBe(400);
  expect((await patch({ name: "Team lead" })).status).toBe(200);
  const read = async () => (await (await GET(new Request("http://localhost"), ctx)).json()).agent;
  expect(await read()).toMatchObject({ name: "Team lead", subagents: [analyst.id, "custom"], maxSubagents: 5 });
  expect((await patch({ subagents: [lead.id, foreign.id], maxSubagents: 1 })).status).toBe(200);
  expect(await read()).toMatchObject({ subagents: [], maxSubagents: 1 });
});
