import { revokeGithubAppToken } from './exchange.mjs';

const token = process.env.STATE_token ?? '';
const githubApiUrl = (process.env['STATE_github-api-url'] ?? '').trim() || 'https://api.github.com';

if (token) {
  process.stdout.write(`::add-mask::${token}\n`);
  try {
    const result = await revokeGithubAppToken({
      token,
      githubApiUrl,
    });
    if (!result.revoked) {
      const detail = result.reason ?? `HTTP ${result.status}`;
      process.stdout.write(
        `::warning::Failed to revoke GitHub App installation token (${detail})\n`,
      );
    }
  } catch (error) {
    process.stdout.write(
      `::warning::Failed to revoke GitHub App installation token (${error.message})\n`,
    );
  }
}
