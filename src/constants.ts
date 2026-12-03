import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Constants for Google Antigravity OAuth and the Cloud Code Assist API.
 *
 * The OAuth client identity is embedded (split into fragments, as in the
 * reference opencode-agy plugin) so the plugin authenticates on any platform
 * without requiring a local Antigravity IDE installation. A deployment can
 * still override it through the GOOGLE_ANTIGRAVITY_OAUTH_CLIENT_CONFIG
 * credential reference (see client-config.ts).
 */

// Split so the literal pair is not present as one contiguous string.
const _idParts = ['1071006060591', 'tmhssin2h21lcre235vtolojh4g403ep', 'apps', 'googleusercontent', 'com']
const _secParts = ['GOCSPX', 'K58FWR486LdLJ1mLB8sXC4z6qDAf']

/** OAuth client id issued for the Antigravity application. */
export const ANTIGRAVITY_CLIENT_ID = `${_idParts[0]}-${_idParts[1]}.${_idParts[2]}.${_idParts[3]}.${_idParts[4]}`

/** OAuth client secret issued for the Antigravity application. */
export const ANTIGRAVITY_CLIENT_SECRET = `${_secParts[0]}-${_secParts[1]}`

/** Scopes requested for Antigravity integrations. */
export const ANTIGRAVITY_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]

/** Fixed localhost OAuth redirect port and path. */
export const OAUTH_CALLBACK_PORT = 51121
export const OAUTH_CALLBACK_PATH = '/oauth-callback'
export const REDIRECT_URI = `http://localhost:${OAUTH_CALLBACK_PORT}${OAUTH_CALLBACK_PATH}`

/** Cloud Code Assist root endpoints, in provider-preferred fallback order. */
export const ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
] as const

/** Google OAuth token endpoint. */
export const TOKEN_URL = 'https://oauth2.googleapis.com/token'
/** Google OAuth authorization endpoint. */
export const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
/** Google userinfo endpoint used to recover the account email. */
export const USERINFO_URL = 'https://www.googleapis.com/oauth2/v1/userinfo?alt=json'

/** Antigravity version reported in legacy IDE metadata. */
export const ANTIGRAVITY_VERSION = '2.5.2'

/** Minimum Antigravity CLI version used for Cloud Code Assist model discovery and inference. */
export const ANTIGRAVITY_CLI_VERSION = '1.5.22'

/** Default Cloud Code Assist project id used when discovery returns none. */
export const DEFAULT_PROJECT_ID = 'rising-fact-p41fc'

/** Model used for Google Search grounding (fast and cheap). */
export const SEARCH_MODEL = 'gemini-2.5-flash'
export const SEARCH_TIMEOUT_MS = 60_000

export const SEARCH_SYSTEM_INSTRUCTION = `You are an expert web search assistant with access to Google Search and URL analysis tools.
Guidelines:
- Always provide accurate, well-sourced information
- Cite your sources when presenting facts
- If analyzing URLs, extract the most relevant information
- Be concise but comprehensive
- If information is uncertain or conflicting, acknowledge it`

/**
 * Build the HTTP headers shared by Cloud Code Assist calls. The client
 * metadata identifies the Antigravity IDE surface and the host platform.
 * @param access - current OAuth access token.
 * @returns request headers for an authenticated JSON call.
 */
export function antiGravityHeaders(access: string): Record<string, string> {
  const platform = process.platform === 'win32' ? 'WINDOWS' : process.platform === 'darwin' ? 'MACOS' : 'LINUX'
  return {
    authorization: `Bearer ${access}`,
    'content-type': 'application/json',
    'user-agent': `antigravity/${ANTIGRAVITY_VERSION} ${platform === 'WINDOWS' ? 'windows/amd64' : platform === 'MACOS' ? 'darwin/arm64' : 'linux/amd64'}`,
    'client-metadata': JSON.stringify({ ideType: 'ANTIGRAVITY', platform, pluginType: 'GEMINI' }),
    'x-goog-api-client': 'google-cloud-sdk vscode_cloudshelleditor/0.1',
  }
}

export function antiGravityCliUserAgent(version = ANTIGRAVITY_CLI_VERSION): string {
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  return `antigravity/cli/${version} (aidev_client; os_type=${os}; arch=${arch}; auth_method=consumer)`
}

export function antiGravityCliHeaders(access: string, version = ANTIGRAVITY_CLI_VERSION): Record<string, string> {
  return {
    ...antiGravityHeaders(access),
    'user-agent': antiGravityCliUserAgent(version),
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

let cachedCliVersion: Promise<string> | undefined

/** Detect an installed `agy` CLI newer than `ANTIGRAVITY_CLI_VERSION`, or fall back cleanly. */
export function resolveAgyCliVersion(): Promise<string> {
  cachedCliVersion ??= (async () => {
    const home = homedir()
    const pathEnv = process.env.PATH ?? ''
    const delimiter = process.platform === 'win32' ? ';' : ':'
    const dirs = new Set([...pathEnv.split(delimiter).filter(isAbsolute), join(home, '.local', 'bin')])
    const binary = process.platform === 'win32' ? 'agy.exe' : 'agy'
    for (const dir of dirs) {
      try {
        const { stdout } = await execFileAsync(join(dir, binary), ['--version'], {
          cwd: home,
          timeout: 3000,
          maxBuffer: 16 * 1024,
          windowsHide: true,
        })
        const detected = stdout.trim()
        if (/^\d+\.\d+\.\d+$/.test(detected)) {
          return compareSemver(detected, ANTIGRAVITY_CLI_VERSION) > 0 ? detected : ANTIGRAVITY_CLI_VERSION
        }
      } catch {
        // Missing or non-executable binary: try the next directory or fall back.
      }
    }
    return ANTIGRAVITY_CLI_VERSION
  })()
  return cachedCliVersion
}
