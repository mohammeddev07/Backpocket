// The version shown at the bottom of Settings. It is the release tag, which is only
// created after a deploy, so a build works out the tag its release will get, with the
// same rule as .github/workflows/release.yml.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface Tag { name: string; sha: string }

const parts = (tag: string) => tag.slice(1).split('.').map(Number);
const byVersion = (a: Tag, b: Tag) => {
  const [x, y] = [parts(a.name), parts(b.name)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/** The tag already on this commit, else package.json's version if it has no tag yet, else the latest tag plus one patch. */
export function releaseVersion(packageVersion: string, tags: Tag[], commit: string): string {
  const versions = tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t.name)).sort(byVersion);
  const here = versions.findLast((t) => t.sha === commit);
  if (here) return here.name.slice(1);
  if (!versions.some((t) => t.name === 'v' + packageVersion)) return packageVersion;
  const [major, minor, patch] = parts(versions.at(-1)!.name);
  return `${major}.${minor}.${patch + 1}`;
}

/** Lines of `git ls-remote --tags`. */
export function parseTags(output: string): Tag[] {
  return [...output.matchAll(/^(\S+)\trefs\/tags\/(\S+)$/gm)].map(([, sha, name]) => ({ sha, name }));
}

/** GitHub's workflow passes the tag. Cloudflare Pages builds by itself, from a clone that may have no tags. */
export function appVersion(env: NodeJS.ProcessEnv = process.env): string {
  if (env.APP_VERSION) return env.APP_VERSION.replace(/^v/, '');
  if (env.CF_PAGES_BRANCH !== 'release') return 'dev';
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  try {
    const tags = execFileSync('git', ['ls-remote', '--tags', 'https://github.com/mohammeddev07/Backpocket.git'], { encoding: 'utf8', timeout: 15_000 });
    return releaseVersion(version, parseTags(tags), env.CF_PAGES_COMMIT_SHA ?? '');
  } catch {
    // A missing patch number is no reason to fail a release.
    return version.split('.').slice(0, 2).join('.');
  }
}
