/** expo-router segments to a screen name: the file pattern, groups dropped ('(app)', '(tabs)'), never the values.
 *  ['(app)', 'person', '[id]'] → '/person/[id]'; [] → '/'. */
export function routeName(segments: readonly string[]): string {
  return '/' + segments.filter((s) => s && !/^\(.*\)$/.test(s)).join('/')
}
