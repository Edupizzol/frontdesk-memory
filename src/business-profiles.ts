import { readdirSync } from "node:fs";
import { join } from "node:path";
import { loadBusinessProfile, type BusinessProfile } from "./business-profile.ts";

/** Every .json profile in a folder, in file name order. Throws if any is invalid, so none is skipped unnoticed. */
export function loadBusinessProfiles(dir: string): BusinessProfile[] {
  const profiles = new Map<string, BusinessProfile>();
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
    const profile = loadBusinessProfile(join(dir, name));
    // The id names the memory file, so two businesses with one id would share their customers' facts.
    if (profiles.has(profile.id)) throw new Error(`Business profile ${join(dir, name)}: id "${profile.id}" is already used by another profile`);
    profiles.set(profile.id, profile);
  }
  if (!profiles.size) throw new Error(`No business profiles (.json files) in ${dir}`);
  return [...profiles.values()];
}
