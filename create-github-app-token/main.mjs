import { DEFAULT_AUDIENCE, exchangeGithubAppToken, writeGithubEnvFile } from './exchange.mjs';

try {
  const tokenEndpoint = (process.env['INPUT_TOKEN-ENDPOINT'] ?? '').trim();
  const audience = (process.env['INPUT_AUDIENCE'] ?? '').trim() || DEFAULT_AUDIENCE;
  const revoke = (process.env['INPUT_REVOKE'] ?? 'true').trim().toLowerCase();
  const githubApiUrl = (process.env['INPUT_GITHUB-API-URL'] ?? '').trim() || 'https://api.github.com';

  const result = await exchangeGithubAppToken({
    tokenEndpoint,
    audience,
    env: process.env,
  });

  process.stdout.write(`::add-mask::${result.token}\n`);

  if (process.env.GITHUB_OUTPUT) {
    await writeGithubEnvFile(process.env.GITHUB_OUTPUT, {
      token: result.token,
      'expires-at': result.expiresAt,
      repository: result.repository,
    });
  }

  if (revoke !== 'false' && process.env.GITHUB_STATE) {
    await writeGithubEnvFile(process.env.GITHUB_STATE, {
      token: result.token,
      'github-api-url': githubApiUrl,
    });
  }
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
