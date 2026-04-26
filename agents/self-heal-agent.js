#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { execSync } from 'child_process';

const argv = yargs(hideBin(process.argv))
  .option('log-file', { type: 'string', demandOption: true })
  .option('workspace-root', { type: 'string', demandOption: true })
  .option('attempt', { type: 'number', demandOption: true })
  .option('max-attempts', { type: 'number', demandOption: true })
  .help()
  .argv;

const {
  LLM_BASE_URL,
  LLM_API_KEY,
  LLM_MODEL,
  LLM_MAX_TOKENS,
  LLM_TEMPERATURE
} = process.env;

if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) {
  console.error('LLM environment variables are not fully configured.');
  process.exit(1);
}

const WORKSPACE = path.resolve(argv.workspaceRoot);
const LOG_FILE = path.resolve(argv.logFile);

async function main() {
  const logContent = fs.readFileSync(LOG_FILE, 'utf8');
  const truncatedLog = logContent.slice(-20000); // last ~20k chars

  const systemPrompt = `
You are an automated CI build-fix assistant.
You receive:
- A build log (last part)
- Information about the workspace layout

Your task:
- Identify the root cause of the failure.
- Propose a minimal patch (unified diff) that fixes the issue.
- The patch must be relative to the workspace root.
- Only modify files under "src" or "tests" directories.
- Do NOT run commands; just produce the patch.
If no clear safe fix is possible, return an empty patch.
`;

  const userPrompt = `
Workspace root: ${WORKSPACE}
Attempt: ${argv.attempt} of ${argv.maxAttempts}

Last part of build log:
\`\`\`
${truncatedLog}
\`\`\`

Return ONLY a unified diff patch between lines:
\`\`\`diff
***PATCH START***
...diff...
***PATCH END***
\`\`\`

If you cannot safely fix, return:
\`\`\`diff
***PATCH START***
***PATCH END***
\`\`\`
`;

  const payload = {
    model: LLM_MODEL,
    max_tokens: parseInt(LLM_MAX_TOKENS || '1024', 10),
    temperature: parseFloat(LLM_TEMPERATURE || '0.2'),
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  console.log('Agent 1: Calling LLM for build-fix suggestion...');
  const resp = await axios.post(
    `${LLM_BASE_URL}/chat/completions`,
    payload,
    {
      headers: {
        'Authorization': `Bearer ${LLM_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    }
  );

  const content = resp.data.choices[0].message.content;
  const match = content.match(/```diff([\s\S]*?)```/);
  if (!match) {
    console.log('Agent 1: No diff block found in LLM response, skipping patch.');
    return;
  }

  const diffBlock = match[1].replace(/^\s*\*{3}PATCH START\*{3}\s*/m, '')
                            .replace(/\s*\*{3}PATCH END\*{3}\s*$/m, '')
                            .trim();

  if (!diffBlock) {
    console.log('Agent 1: Empty patch returned, no changes applied.');
    return;
  }

  const patchFile = path.join(WORKSPACE, `.llm_patch_attempt_${argv.attempt}.diff`);
  fs.writeFileSync(patchFile, diffBlock, 'utf8');
  console.log(`Agent 1: Applying patch: ${patchFile}`);

  try {
    execSync(`cd ${WORKSPACE} && git apply --whitespace=fix ${patchFile}`, { stdio: 'inherit' });
    console.log('Agent 1: Patch applied successfully.');
  } catch (e) {
    console.error('Agent 1: Failed to apply patch: ', e.message);
    // Let Jenkins retry build anyway; failure here will manifest in next attempt
  }
}

main().catch(err => {
  console.error('Agent 1 error:', err);
  process.exit(1);
});
