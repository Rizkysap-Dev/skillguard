// Backward-compatible re-export for OpenBot SKILL.md adapter consumers.
// Canonical implementation lives in ./skill.js (cross-agent Agent Skills standard).
export {
  AdapterError,
  parseFrontmatter,
  extractToolReferences,
  generateSkillFixture,
  initSkillFixture,
} from './skill.js';
