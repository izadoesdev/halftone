/** The lines around a mistake, and where in them it is. */
export type MarkedCode = { code: string; firstLine: number; line: number; column: number; length: number };

/** One thing that went wrong, as data. Files are named from the project folder. */
export interface DevProblem {
  title: string;
  /** The file with the mistake, then others the message names, such as the second of two routes with one address. */
  files: string[];
  /** In the first file, and only when the place is known. */
  source?: MarkedCode;
  fix?: string;
}

/** What the browser and the dev MCP get to know about a failed build or request. */
export interface DevErrorReport extends DevProblem {
  kind: "build" | "runtime";
  /** Every problem, printed the way the terminal shows them. */
  text: string;
  versions: string;
}
