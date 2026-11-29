// The skill-name rule, which server names follow too: groups of a-z and 0-9 joined by single hyphens. Names are also at most 64
// characters, which each check adds.
export const skillNamePattern = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
