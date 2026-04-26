#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import glob from 'glob';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

const argv = yargs(hideBin(process.argv))
  .option('changed-files', { type: 'string', demandOption: true })
  .option('all-tests-glob', { type: 'string', demandOption: true })
  .option('output-priority-tests', { type: 'string', demandOption: true })
  .option('max-priority-tests', { type: 'number', default: 50 })
  .help()
  .argv;

const {
  LLM_BASE_URL,
  LLM_API_KEY,
  LLM_MODEL,
  LLM_MAX_TOKENS,
  LLM_TEMPERATURE
} = process.env;

function readChangedFiles(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
}

function getAllTests(pattern) {
  return glob.sync(pattern, { nodir: true });
}

// --- Heuristics ---------------------------------------------------------

function normalize(p) {
  return p.replace(/\\/g, '/');
}

function filenameBase(p) {
  const b = path.basename(p);
  return b.replace(/\.(test|spec)\.[^.]+$/, '').replace(/\.[^.]+$/, '');
}

function pathSegments(p) {
  return normalize(p).split('/').filter(Boolean);
}

/**
 * Score how likely a testFile is related to changedFile.
 * Higher is better.
 */
function scorePair(changedFile, testFile) {
  const cNorm = normalize(changedFile);
  const tNorm = normalize(testFile);

  let score = 0;

  // 1. Same directory or parent-child relationship
  const cDir = path.dirname(cNorm);
  const tDir = path.dirname(tNorm);
  if (cDir === tDir) score += 30;
  else if (tDir.startsWith(cDir) || cDir.startsWith(tDir)) score += 20;

  // 2. Filename base similarity
  const cBase = filenameBase(cNorm).toLowerCase();
  const tBase = filenameBase(tNorm).toLowerCase();
  if (cBase && tBase) {
    if (cBase === tBase) score += 40;
    else if (tBase.includes(cBase) || cBase.includes(tBase)) score += 25;
  }

  // 3. Shared path segments
  const cSegs = new Set(pathSegments(cDir));
  const tSegs = new Set(pathSegments(tDir));
  let shared = 0;
  for (const s of cSegs) if (tSegs.has(s)) shared++;
  score += shared * 5;

  // 4. De-emphasize infra / config files
  if (cNorm.includes('package.json') || cNorm.includes('webpack') || cNorm.includes('vite.config')) {
    score -= 10;
  }

  return score;
}

/**
 * Heuristic candidate selection:
 * - For each changed file, score all tests.
 * - Take top N overall.
 */
function heuristicCandidates(changedFiles, allTests, maxCandidates) {
  const scores = new Map(); // testFile -> score
  for (const cf of changedFiles) {
    for (const tf of allTests) {
      const s = scorePair(cf, tf);
      if (s <= 0) continue;
      scores.set(tf, (scores.get(tf) || 0) + s);
    }
  }

  const sorted = Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxCandidates)
    .map(([testFile]) => testFile);

  return sorted;
}

// --- LLM ranking (optional, secondary) ----------------------------------

async function llmRank(changedFiles, candidateTests) {
  if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) {
    // LLM not configured – return candidates as-is
    return candidateTests;
  }

  if (candidateTests.length === 0) return [];

  const systemPrompt = `
You are an intelligent test prioritization assistant for CI.
You get:
- A list of changed source files
- A list of candidate test files (already heuristically filtered)

Task:
- Reorder the candidate tests from most to least important
  based on likelihood of being affected by the changes.
- Keep the list short if many are weakly related.
- Return exactly the reordered list, one path per line, no extra text.
`;

  const userPrompt = `
Changed source files:
${changedFiles.join('\n')}

Candidate test files:
${candidateTests.join('\n')}

Return ONLY the reordered candidate test files, one per line.
Do not add explanations or other text.
`;

  const payload = {
    model: LLM_MODEL,
    max_tokens: parseInt(LLM_MAX_TOKENS || '512', 10),
    temperature: parseFloat(LLM_TEMPERATURE || '0.1'),
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  try {
    console.log('Agent 2: Calling LLM for ranking...');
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

    const content = resp.data.choices[0].message.content || '';
    const lines = content
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .filter(l => !l.startsWith('```'));

    // Keep only original candidates, preserve order as LLM gave
    const setCandidates = new Set(candidateTests.map(normalize));
    const ordered = [];
    for (const line of lines) {
      const norm = normalize(line);
      if (setCandidates.has(norm)) {
        ordered.push(candidateTests.find(t => normalize(t) === norm));
      }
    }

    // If LLM output is too weird, fall back to heuristic order
    if (ordered.length === 0) return candidateTests;

    // Also append any missing candidates at the end (to avoid losing tests)
    for (const t of candidateTests) {
      if (!ordered.includes(t)) ordered.push(t);
    }
    return ordered;
  } catch (e) {
    console.error('Agent 2: LLM ranking failed, using heuristic order. Reason:', e.message);
    return candidateTests;
  }
}

// --- Main ---------------------------------------------------------------

async function main() {
  const changedFilesPath = path.resolve(argv.changedFiles);
  const outputPath = path.resolve(argv.outputPriorityTests);

  const changedFiles = readChangedFiles(changedFilesPath);
  if (changedFiles.length === 0) {
    console.log('Agent 2: No changed files detected, no priority tests.');
    fs.writeFileSync(outputPath, '', 'utf8');
    return;
  }

  const allTests = getAllTests(argv.allTestsGlob);
  if (allTests.length === 0) {
    console.log('Agent 2: No tests found matching glob, nothing to prioritize.');
    fs.writeFileSync(outputPath, '', 'utf8');
    return;
  }

  // Step 1: heuristic pre-selection
  const heuristic = heuristicCandidates(changedFiles, allTests, argv.maxPriorityTests);
  if (heuristic.length === 0) {
    console.log('Agent 2: Heuristics found no related tests. Leaving priority list empty.');
    fs.writeFileSync(outputPath, '', 'utf8');
    return;
  }

  // Step 2: optional LLM ranking
  const ranked = await llmRank(changedFiles, heuristic);

  // Final safety: ensure files exist
  const finalList = ranked.filter(t => fs.existsSync(path.resolve(t)));

  console.log(`Agent 2: Selected ${finalList.length} priority tests.`);
  fs.writeFileSync(outputPath, finalList.join('\n'), 'utf8');
}

main().catch(err => {
  console.error('Agent 2 error:', err);
  process.exit(1);
});
