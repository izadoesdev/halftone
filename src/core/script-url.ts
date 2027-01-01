/** The attributes that hold an address, in every spelling: a browser reads HREF and href as the same name. */
const URL_ATTRIBUTE = /^(?:href|src|(?:form)?action|data|xlink:?href)$/i;

export const isUrlAttribute = (name: string): boolean => URL_ATTRIBUTE.test(name);

/**
 * Whether an attribute holds a `javascript:` address, which runs as code in the page. Such an attribute is left out. Only
 * its start tells, not `URL.parse()`: that refuses "javascript://\0", which HTML turns into an address that runs.
 */
export function isScriptUrl(attribute: string, value: string): boolean {
  // Almost every value is ruled out here. A browser skips spaces and control characters first, then comes a "J" or "j".
  const first = value.charCodeAt(0);
  if (first > 32 && (first | 32) !== 106) return false;
  // It also skips tabs and line ends anywhere.
  return isUrlAttribute(attribute) && /^[\0- ]*javascript:/i.test(value.replace(/[\t\n\r]/g, ""));
}
