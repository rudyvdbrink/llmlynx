// Tests of the skills a message gives the model with their slash commands.

import { describe, expect, it } from "vitest";
import { newUser } from "@/test/db";
import { commandSkills, createSkill, givenSkills } from "./skills";

describe("the skills a message gives with their commands", () => {
  it("are the user's own, wherever the commands are in the text, each once and in order", async () => {
    const userId = await newUser();
    const skill = (name: string, command: string | null) => createSkill(userId, { name, description: "", body: `Do ${name}.`, command });
    await skill("Review", "review");
    await skill("Trip", "trip");
    await skill("No command", null);
    const names = async (message: string, user = userId) => (await commandSkills(user, message)).map((s) => s.name);

    expect(await commandSkills(userId, "please look at this /review")).toEqual([{ name: "Review", command: "review", body: "Do Review." }]);
    expect(await names("first /trip, then /Review and /trip again")).toEqual(["Trip", "Review"]);
    expect(await names("see /etc/hosts, /nope and https://a.example/review")).toEqual([]);
    expect(await names("no command")).toEqual([]);
    expect(await names("/review", await newUser())).toEqual([]);
  });

  it("are read from what is stored with the message", () => {
    const review = { name: "Review", command: "review", body: "Do Review." };
    expect(givenSkills({ requestId: "r", skills: [review, { name: "Broken" }] })).toEqual([review]);
    expect(givenSkills({ skill: review })).toEqual([review]);
    expect(givenSkills(null)).toEqual([]);
  });
});
