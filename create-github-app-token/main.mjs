import {
  DEFAULT_AUDIENCE,
  exchangeGithubAppToken,
  parsePermissionsInput,
  validateHttpsUrl,
  writeGithubEnvFile,
} from './exchange.mjs';

try {
  const tokenEndpoint = (process.env['INPUT_TOKEN-ENDPOINT'] ?? '').trim();
  const audience = (process.env['INPUT_AUDIENCE'] ?? '').trim() || DEFAULT_AUDIENCE;
  const permissions = parsePermissionsInput(process.env['INPUT_PERMISSIONS'] ?? '');
  const revoke = (process.env['INPUT_REVOKE'] ?? 'true').trim().toLowerCase();
  const githubApiUrl = (process.env['INPUT_GITHUB-API-URL'] ?? '').trim() || 'https://api.github.com';

  // Fail closed before minting a live token if revocation is enabled and github-api-url is invalid.
  if (revoke !== 'false') {
    validateHttpsUrl(githubApiUrl, 'github-api-url');
  }

  const result = await exchangeGithubAppToken({
    tokenEndpoint,
    audience,
    permissions,
    env: process.env,
    onOidcToken: (oidcToken) => {
      process.stdout.write(`::add-mask::${oidcToken}\n`);
    },
  });

  process.stdout.write(`::add-mask::${result.token}\n`);

  // Persist GITHUB_STATE before GITHUB_OUTPUT so an output-file failure cannot orphan a live token.
  if (revoke !== 'false' && process.env.GITHUB_STATE) {
    await writeGithubEnvFile(process.env.GITHUB_STATE, {
      token: result.token,
      'github-api-url': githubApiUrl,
    });
  }

  if (process.env.GITHUB_OUTPUT) {
    await writeGithubEnvFile(process.env.GITHUB_OUTPUT, {
      token: result.token,
      'expires-at': result.expiresAt,
      repository: result.repository,
    });
  }
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
