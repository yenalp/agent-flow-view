'use strict';
// Best-effort masking of secrets before text reaches the request feed (it gets screenshotted).
// Shell references such as $TOKEN or $(pass show x) are not secrets, so they stay readable.
const M = '••••';
const VAL = `(?:"(?!\\$)[^"]*"|'[^']*'|(?!["'$])[^\\s"'&;|,)}]+)`;
const NAME = '(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|signature|credential)';

const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, M],
  [/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, M],                                            // JWT
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, M],                                                   // AWS key id
  [/\b(?:gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|sk-[\w-]{16,}|xox[a-z]-[\w-]{10,}|npm_\w{20,}|AIza[\w-]{30,})/g, M],
  [/(\b(?:bearer|basic)\s+)(?!\$)[\w.~+\/=-]{6,}/gi, `$1${M}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@\/"']*:)(?!\$)[^\s@\/"']+(?=@)/gi, `$1${M}`],            // scheme://user:pass@
  [/([?&](?:[\w-]*(?:token|key|secret|password|signature)|sig|code)=)(?!\$)[^\s&"'#]+/gi, `$1${M}`],
  [new RegExp(`((?:^|\\s)--?[\\w-]*${NAME}(?:=|\\s+))(?!-)${VAL}`, 'gi'), `$1${M}`],       // --password x
  [new RegExp(`(\\b[\\w-]*${NAME}["']?\\s*[=:]\\s*)(?!${M})${VAL}`, 'gi'), `$1${M}`],       // TOKEN=x, "token": "x"
  [/(\bcurl\b[^\n|;]*?\s(?:-u|--user)[\s=]*["']?[^\s:"'$]+:)(?!\$)[^\s"']+/g, `$1${M}`],     // curl -u user:pass
];

function redact(s) {
  if (typeof s !== 'string') return s;
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s;
}

module.exports = { redact };
