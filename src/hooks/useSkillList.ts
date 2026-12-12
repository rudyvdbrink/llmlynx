"use client";

import { useEffect, useState } from "react";
import type { SkillSummary } from "@/lib/types";

/** The user's skills, without their text (GET /api/skills); null until they are in, [] when they could not be loaded. */
export function useSkillList(): SkillSummary[] | null {
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/skills")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (live) setSkills(Array.isArray(data?.skills) ? data.skills : []);
      })
      .catch(() => {
        if (live) setSkills([]);
      });
    return () => {
      live = false;
    };
  }, []);
  return skills;
}
