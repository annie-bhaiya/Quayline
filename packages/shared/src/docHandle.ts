// Document slot handle (DECISIONS V-018): `doc:` + 26 base32 characters (130 random bits). The one definition every package checks
// handles against (orchestrator routes and window auth, MCP skills, chat window, intake page). Pure: no imports.

/** The handle without anchors, for building URL / route patterns. */
export const DOC_HANDLE_SRC = "doc:[a-z2-7]{26}";
/** A whole string that is a document handle. */
export const DOC_HANDLE_RE = new RegExp(`^${DOC_HANDLE_SRC}$`);
