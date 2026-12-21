/**
 * Run git operations that talk to GitHub without ever putting the token in a
 * URL, argv, or `.git/config`. The token is passed only through this child
 * process's env and read by an inline credential helper, so git errors can't
 * echo it and the coding agent (which works in the checkout) can't read it.
 */

const TOKEN_ENV = 'MOOMIE_GIT_TOKEN';

// `credential.helper=` first clears any inherited helpers (e.g. a system
// credential manager) so ours is the only one consulted.
const HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${TOKEN_ENV}"; }; f`;

export function authenticatedGitArgs(args: string[]): string[] {
  return ['-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`, ...args];
}

export function authenticatedGitEnv(token: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, [TOKEN_ENV]: token, GIT_TERMINAL_PROMPT: '0' };
}

export function githubRemoteUrl(owner: string, repo: string): string {
  return `https://github.com/${owner}/${repo}.git`;
}
