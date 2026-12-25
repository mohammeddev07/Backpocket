import { describe, expect, it } from 'vitest';
import { appVersion, parseTags, releaseVersion } from './app-version';

const tags = parseTags('aaa\trefs/tags/v2.0.0\nbbb\trefs/tags/v2.0.9\nccc\trefs/tags/v2.0.12\nddd\trefs/tags/v2.0.10\neee\trefs/tags/v2.0.10^{}\nfff\trefs/tags/old\n');

describe('the version in Settings', () => {
  it('is the tag this release will get', () => {
    expect(releaseVersion('2.0.0', tags, 'new')).toBe('2.0.13');
    expect(releaseVersion('2.1.0', tags, 'new')).toBe('2.1.0');
    expect(releaseVersion('2.0.0', [], 'new')).toBe('2.0.0');
  });
  it('is the existing tag when the commit is built again', () => {
    expect(releaseVersion('2.0.0', tags, 'ccc')).toBe('2.0.12');
    expect(releaseVersion('2.0.0', tags, 'bbb')).toBe('2.0.9');
  });
  it('comes from the release workflow, and is only "dev" elsewhere', () => {
    expect(appVersion({ APP_VERSION: 'v2.0.13' })).toBe('2.0.13');
    expect(appVersion({})).toBe('dev');
    expect(appVersion({ CF_PAGES_BRANCH: 'develop' })).toBe('dev');
  });
});
