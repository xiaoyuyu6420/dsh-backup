const literal = (c) => c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// End of the outer glob bracket, accounting for nested POSIX bracket constructs.
function classEnd(pattern, start) {
  let end = start + 1;
  if (pattern[end] === '!' || pattern[end] === '^') end++;
  if (pattern[end] === ']') end++;
  while (end < pattern.length && pattern[end] !== ']') {
    if (pattern[end] === '\\' && end + 1 < pattern.length) { end += 2; continue; }
    if (pattern[end] === '[' && ':=.'.includes(pattern[end + 1] ?? ' ')) {
      const innerEnd = pattern.indexOf(`${pattern[end + 1]}]`, end + 2);
      if (innerEnd !== -1) { end = innerEnd + 2; continue; }
    }
    end++;
  }
  return end;
}

/** Compile BSD tar's smaller glob dialect without broadening a user's redaction. */
export function bsdRedactionPattern(pattern) {
  let result = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\' && i + 1 < pattern.length) {
      result += pattern[i] + pattern[++i];
    } else if (pattern[i] === '[') {
      const end = classEnd(pattern, i);
      if (end === pattern.length) { result += '\\['; continue; }
      const body = pattern.slice(i + 1, end)
        .replace(/\[:digit:\]/g, '0-9')
        .replace(/\[:xdigit:\]/g, '0-9A-Fa-f');
      if (/\[[:=.]/.test(body)) {
        throw new Error('当前系统 tar 不支持这条自定义脱敏规则的 POSIX 字符类。请使用明确的字符范围（例如 [0-9]）或明确的文件名；已停止备份以避免凭据入档。');
      }
      result += '[' + body.replace(/^([!^]?)\]/, '$1\\]') + ']';
      i = end;
    } else {
      result += pattern[i];
    }
  }
  return result;
}

// tar excludes are unanchored globs and '*' may cross directory separators.
// POSIX character classes depend on the tar process locale; conservatively match
// any character for those classes instead of risking a plaintext ZIP disclosure.
export function compileRedaction(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') source += '[\\s\\S]*';
    else if (c === '?') source += '[\\s\\S]';
    else if (c === '\\' && i + 1 < pattern.length) source += literal(pattern[++i]);
    else if (c === '[') {
      const end = classEnd(pattern, i);
      if (end === pattern.length) { source += '\\['; continue; }
      const body = pattern.slice(i + 1, end);
      const negated = body.startsWith('!') || body.startsWith('^');
      const chars = (negated ? body.slice(1) : body).replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
      const bracket = `[${negated ? '^' : ''}${chars}]`;
      try {
        new RegExp(bracket);
        source += body.includes('[') ? '[\\s\\S]' : bracket;
      } catch { source += '[\\s\\S]'; }
      i = end;
    } else source += literal(c);
  }
  return new RegExp(`(?:^|/)${source}(?:/|$)`);
}

export function matchesRedaction(rel, pattern) {
  return compileRedaction(pattern).test(rel);
}
