/**
 * Checks whether a failed publish left a package version on its npm registry.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

console.log(checkPublishedVersion(process.argv[2]));

function checkPublishedVersion(version: string) {
  try {
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
    const { name, publishConfig = {} } = manifest;
    if (typeof name !== 'string' || !name || !version || manifest.version !== version) return 'unknown';

    const registryOptions = getRegistryOptions(name, publishConfig);
    if (!registryOptions) return 'unknown';

    const lookup = spawnSync('npm', [
      'view', `${name}@${version}`, 'version', '--json',
      '--prefer-online', '--prefer-offline=false', '--offline=false', '--fetch-retries=0',
      ...registryOptions,
    ], { encoding: 'utf8', timeout: 15_000 });

    if (lookup.error || lookup.signal) return 'unknown';
    const result = JSON.parse(lookup.stdout);
    if (lookup.status === 0 && result === version) return 'present';
    if (lookup.status !== 0 && result?.error?.code === 'E404') return 'absent';
  } catch {
    return 'unknown';
  }
  return 'unknown';
}

function getRegistryOptions(name: string, publishConfig: Record<string, unknown>) {
  // npm view reads .npmrc itself. Forward the package's registry overrides
  // because npm only applies publishConfig automatically during publish.
  const packageScope = name.startsWith('@') ? name.split('/')[0] : '';
  const scopedRegistryKey = `${packageScope}:registry`;
  const registryKeys = Object.keys(publishConfig)
    .filter(key => key === 'registry' || key.endsWith(':registry'));
  const options = [];
  if ('scope' in publishConfig) return;
  for (const key of registryKeys) {
    if (key !== 'registry' && key !== scopedRegistryKey) return;
    const registry = publishConfig[key];
    if (typeof registry !== 'string') return;
    const url = URL.parse(registry);
    if (url?.protocol !== 'https:' && url?.protocol !== 'http:') return;
    options.push(`--${key}=${registry}`);
  }
  return options;
}
