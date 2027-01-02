/** Readable by scripts: the mark of whoever is signed in. It is missing while nobody is. */
export const VISITOR_COOKIE = "bj_visitor";
/** What the mark was made with. Only the server can read it. */
export const VISITOR_KEY_COOKIE = "bj_visitor_key";
/** With a request: whose page it comes from. With the answer to a soft move or a form: whose answer it is. */
export const VISITOR_HEADER = "X-Bloodjet-Visitor";
/** The start of the comment before a page that was made for one visitor. Its mark follows. */
export const VISITOR_COMMENT = "bj-visitor ";
/** The longest mark. */
export const MARK_LENGTH = 32;
/** The mark on a page that was made for one visitor while nobody was signed in. */
export const NOBODY = "0";
/** The mark when nobody can tell who the visitor is. It equals nothing, not even itself. */
export const UNKNOWN = "?";
/** In the header of an answer that makes its sender somebody else, such as a login: before the mark of whom they are then. */
export const BECOMES = ">";
