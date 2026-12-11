import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKSPACE_ROOT = path.resolve(__dirname, '../..');

const ALLOWED_RUNTIME_DEPENDENCIES = new Set([
  'react',
  'react-dom',
  '@supabase/supabase-js',
]);

const FORBIDDEN_PACKAGES = [
  'simple-peer',
  'peerjs',
  'livekit-client',
  'mediasoup',
  'mediasoup-client',
  'daily-co',
  '@daily-co/daily-js',
  'socket.io',
  'socket.io-client',
  'twilio-video',
  'agora-rtc-sdk-ng',
  'lucide-react',
  '@zoom/videosdk',
  'lib-jitsi-meet',
  'adapterjs',
  'webrtc-adapter',
];

function collectSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }

  return files;
}

function extractModuleSpecifiers(sourceText: string): string[] {
  const specifiers: string[] = [];
  const staticImportRegex =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicImportRegex = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const requireRegex = /require\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const regex of [staticImportRegex, dynamicImportRegex, requireRegex]) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sourceText)) !== null) {
      specifiers.push(match[1]);
    }
  }

  return specifiers;
}

function getPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return `${scope}/${name ?? ''}`;
  }
  return specifier.split('/')[0];
}

describe('dependencyAudit', () => {
  it('restricts package.json runtime dependencies strictly to react, react-dom, and @supabase/supabase-js', () => {
    const pkgRaw = fs.readFileSync(
      path.join(WORKSPACE_ROOT, 'package.json'),
      'utf8',
    );
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    const depNames = Object.keys(pkg.dependencies ?? {}).sort();
    expect(depNames).toEqual(Array.from(ALLOWED_RUNTIME_DEPENDENCIES).sort());

    const allDeclared = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    for (const forbidden of FORBIDDEN_PACKAGES) {
      expect(allDeclared).not.toContain(forbidden);
    }
  });

  it('has zero forbidden third-party WebRTC, conferencing, or UI library imports in src/', () => {
    const srcDir = path.join(WORKSPACE_ROOT, 'src');
    const sourceFiles = collectSourceFiles(srcDir);
    expect(sourceFiles.length).toBeGreaterThan(0);

    for (const filePath of sourceFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const specifiers = extractModuleSpecifiers(content);

      for (const specifier of specifiers) {
        if (specifier.startsWith('.') || specifier.startsWith('/')) {
          continue;
        }
        const pkgName = getPackageName(specifier);
        for (const forbidden of FORBIDDEN_PACKAGES) {
          expect(pkgName, `Forbidden import "${specifier}" in ${filePath}`).not.toBe(
            forbidden,
          );
        }
        expect(
          ALLOWED_RUNTIME_DEPENDENCIES.has(pkgName),
          `Unexpected external runtime import "${specifier}" in ${filePath}`,
        ).toBe(true);
      }
    }
  });
});
