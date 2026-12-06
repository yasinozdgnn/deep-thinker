import { ArchitectAgent } from '../architect/index.js';
import { CoderAgent, QAAgent, UIDesignerAgent, BackendDesignerAgent } from './agents.js';
import { TaskSplitter } from './task-splitter.js';
import { SandboxManager } from '../../sandbox/index.js';
import { writeFileContent, robustJSONParse, resolveSafePath } from '../../helpers/index.js';
import { callAI } from '../../helpers/ai-client.js';
import { validateBlueprint, createEmptyBlueprint } from '../../types/blueprint.js';
import path from 'path';
import fs from 'fs/promises';

export class SwarmOrchestrator {
  constructor(projectPath, config = {}) {
    this.projectPath = projectPath;
    this.architect = new ArchitectAgent({
      useLayeredAnalysis: true,
      autoSaveArchitectureDoc: true
    });
    this.uiDesigner = new UIDesignerAgent();
    this.backendDesigner = new BackendDesignerAgent();
    this.coder = new CoderAgent();
    this.qa = new QAAgent();
    this.sandbox = new SandboxManager();
    this.history = [];
    this.config = {
      requireApproval: false,
      maxRetries: 1,
      maxFeedbackCycles: 1, // Geri bildirim döngüsü en fazla 1 kere — prompt şişmesini önler
      // QA used to run exactly once: it "applied fixes" and never checked whether they
      // worked, so a broken project was reported as finished. Bounded re-audit loop.
      maxQaReaudits: 2,
      // QA used to see only the last 5 files. Now every file is sent, each truncated
      // and the payload capped, and truncation is reported out loud.
      qaMaxFileChars: 4000,
      qaMaxTotalChars: 60000,
      // Missing-dependency "auto healing" used to print that it was repairing files
      // and create nothing. It now really asks the coder for the file (bounded).
      autoHeal: true,
      maxAutoHealFiles: 3,
      ...config
    };
    this.currentBlueprint = null;
    this.feedbackCycles = 0;
    // Per-task completion tracking: TODO.md entries are ticked only for tasks that
    // actually wrote at least one file, instead of "index < batchEnd".
    this.completedTaskIds = new Set();
    this.writeStats = { attempted: 0, succeeded: 0, failed: [] };
    this.qaResult = null;
    this.colors = {
      reset: "\x1b[0m",
      bright: "\x1b[1m",
      dim: "\x1b[2m",
      green: "\x1b[32m",
      yellow: "\x1b[33m",
      cyan: "\x1b[36m",
      magenta: "\x1b[35m",
      red: "\x1b[31m",
      blue: "\x1b[34m"
    };
    
    this.agents = {
        architect: { name: 'Archie', icon: '📐', color: this.colors.cyan },
        ui_designer: { name: 'UIna', icon: '🎨', color: this.colors.blue },
        backend_designer: { name: 'Data', icon: '🗄️', color: this.colors.yellow },
        coder: { name: 'Codey', icon: '👨‍💻', color: this.colors.green },
        qa: { name: 'Tester', icon: '🧪', color: this.colors.magenta },
        system: { name: 'Swarm', icon: '🐝', color: this.colors.yellow }
    };
  }

  speak(from, to, message) {
    const sender = this.agents[from] || this.agents.system;
    const receiver = this.agents[to] ? `${this.agents[to].icon} ${this.agents[to].name}` : '👤 User';
    
    console.log(`\n${sender.color}${this.colors.bright}${sender.icon} ${sender.name}${this.colors.reset} ${this.colors.dim}→ ${receiver}${this.colors.reset}`);
    console.log(`${this.colors.bright}"${message}"${this.colors.reset}`);
  }

  thinking(agentKey, message = "Thinking...") {
    const agent = this.agents[agentKey] || this.agents.system;
    process.stderr.write(`${this.colors.dim}${agent.icon} ${agent.name} is ${message}...${this.colors.reset}\r`);
  }

  async runSwarm(task) {
    this.log('🚀 Swarm started for task: ' + task);

    const blueprint = await this.architectPhase(task);

    // 🎨 TASARIM FAZI: UI Designer + Backend Designer paralel çalışır
    await this.designPhase(blueprint);

    // Generate TODO.md and start the Micro-Task Factory
    await this.initializeFactory(blueprint);

    const codeFiles = await this.executeAtomicLoop(blueprint);

    // 🔍 FINAL INTEGRITY GATE: Tüm dosyaları kalite, tutarlılık ve UI bütünlüğü için denetle
    const integrityResult = await this.finalIntegrityGate(codeFiles, blueprint);
    // Report what actually happened. The old check was `if (result.fixed)` where `fixed`
    // was true whenever issues merely EXISTED, which announced "fixes applied" even when
    // the fix pass failed or was never reached.
    if (integrityResult.outcome === 'fixed') {
      this.log(`${this.colors.green}✅ Integrity fixes applied (${integrityResult.fixedFiles.length} file(s)).${this.colors.reset}`);
    } else if (integrityResult.outcome === 'not-fixed') {
      this.log(`${this.colors.yellow}⚠️ Integrity issues remain — the fix pass produced nothing usable (${integrityResult.reason || 'see log above'}).${this.colors.reset}`);
    } else if (integrityResult.outcome === 'error') {
      this.log(`${this.colors.red}⚠️ Integrity fix pass failed: ${integrityResult.reason}. Generated files are on disk but were NOT repaired.${this.colors.reset}`);
    } else if (integrityResult.outcome === 'no-issues') {
      this.log(`${this.colors.green}✅ Integrity Gate: no HIGH severity issues.${this.colors.reset}`);
    } else if (integrityResult.outcome === 'no-files') {
      this.log(`${this.colors.yellow}⚠️ Integrity Gate skipped: no files were generated.${this.colors.reset}`);
    }

    this.log('✅ Swarm finished.');
    return {
      blueprint,
      codeFiles,
      uiDesign: this.uiDesign,
      backendDesign: this.backendDesign,
      integrity: integrityResult,
      qa: this.qaResult,
      writeStats: this.writeStats,
      summary: 'Swarm completed all phases using Micro-Tasking Factory Mode.'
    };
  }

  /**
   * Normalise whatever the architect returned into a blueprint whose arrays and
   * objects are safe to dereference.
   *
   * `architectPhase` calls `singlePassAnalysis` directly, which bypasses
   * `validateBlueprint`/`fixBlueprint`. Every downstream phase then did
   * `blueprint.execution_steps.length` and crashed with a TypeError when the model
   * omitted the key (or answered with prose). Normalising here fixes it once.
   */
  _normalizeBlueprint(raw, task) {
    const projectName = (raw && typeof raw === 'object' && typeof raw.project_name === 'string')
      ? raw.project_name
      : (this.architect.extractProjectName(typeof task === 'string' ? task : '') || 'New Project');

    let blueprint = (raw && typeof raw === 'object' && !Array.isArray(raw))
      ? { ...raw }
      : createEmptyBlueprint(projectName);

    // Coerce tech_stack entries: a non-string entry used to blow up
    // `stack.map(s => s.toLowerCase())` inside prompts/frameworks.js.
    const coercedStack = this._coerceStringList(blueprint.tech_stack);
    if (coercedStack.length === 0) {
      this.log(`${this.colors.dim}⚠️ Blueprint has no usable tech_stack — falling back to architect defaults.${this.colors.reset}`);
    }
    blueprint.tech_stack = coercedStack.length > 0 ? coercedStack : [...(this.architect.config.defaultTechStack || [])];

    if (!blueprint.architecture || typeof blueprint.architecture !== 'object' || Array.isArray(blueprint.architecture)) {
      blueprint.architecture = createEmptyBlueprint(projectName).architecture;
    }

    const validation = validateBlueprint(blueprint);
    if (!validation.valid) {
      this.log(`${this.colors.yellow}⚠️ Blueprint validation warnings: ${validation.errors.join(', ')}${this.colors.reset}`);
      blueprint = this.architect.fixBlueprint(blueprint, validation.errors);
    }

    // Belt and braces: fixBlueprint is allowed to leave these alone.
    if (!Array.isArray(blueprint.execution_steps)) blueprint.execution_steps = [];
    if (!Array.isArray(blueprint.tech_stack)) blueprint.tech_stack = [...(this.architect.config.defaultTechStack || [])];
    if (!blueprint.architecture || typeof blueprint.architecture !== 'object') {
      blueprint.architecture = createEmptyBlueprint(projectName).architecture;
    }
    if (typeof blueprint.project_name !== 'string' || blueprint.project_name.trim() === '') {
      blueprint.project_name = projectName;
    }

    return blueprint;
  }

  /** Turn anything model-shaped into a list of non-empty strings. */
  _coerceStringList(value) {
    const list = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
    return list
      .map(item => {
        if (typeof item === 'string') return item.trim();
        if (item === null || item === undefined) return '';
        if (typeof item === 'object') {
          const named = item.name || item.tech || item.title || item.language || item.stack;
          if (typeof named === 'string') return named.trim();
          return '';
        }
        return String(item).trim();
      })
      .filter(Boolean);
  }

  async architectPhase(task) {
    this.speak('architect', 'system', `I'm analyzing the request. Let's design a robust blueprint for: ${task}`);
    this.thinking('architect');
    // Tek geçişli analiz: runShardedAnalysis (N+1 çağrı) yerine singlePassAnalysis (1 çağrı)
    // Böylece prompt şişmesi ve timeout riski azalır
    const rawBlueprint = await this.architect.singlePassAnalysis(task, {});
    // Guard every array access downstream of this point (bug: execution_steps.length TypeError).
    const blueprint = this._normalizeBlueprint(rawBlueprint, task);

    this.currentBlueprint = blueprint;
    this.history.push({
      role: 'architect',
      type: 'blueprint',
      content: blueprint
    });

    const stepCount = Array.isArray(blueprint.execution_steps) ? blueprint.execution_steps.length : 0;
    this.speak('architect', 'system', `Blueprint for "${blueprint.project_name}" is ready! It includes ${stepCount} atomic steps.`);
    return blueprint;
  }

  /**
   * 🎨 Tasarım Fazı — UI Designer + Backend Designer paralel çalışır.
   * Mevcut proje varsa UI desenlerini otomatik tespit eder.
   */
  async designPhase(blueprint) {
    this.log(`${this.colors.blue}🎨 Starting Design Phase...${this.colors.reset}`);

    // Mevcut projedeki UI dosyalarını tara
    const existingUI = await this._detectExistingUI(blueprint);

    this.speak('ui_designer', 'system', `I'll design the UI${existingUI ? ', matching existing patterns' : ' from scratch (modern & sleek)'}.`);
    this.speak('backend_designer', 'system', `I'll design the backend architecture, database schema, and API structure.`);

    this.thinking('ui_designer', 'designing UI components and layout');
    this.thinking('backend_designer', 'designing backend architecture');

    // === PARALEL: UI ve Backend tasarımı aynı anda ===
    const [uiDesignRaw, backendDesignRaw] = await Promise.all([
      this.uiDesigner.think({
        task: blueprint.project_name,
        architecture: blueprint.architecture,
        existingUI: existingUI
      }),
      this.backendDesigner.think({
        task: blueprint.project_name,
        architecture: blueprint.architecture
      })
    ]);

    // Parse JSON çıktıları.
    // BUG FIX: `JSON.parse(this.parseAgentResponse(raw) || raw)` — parseAgentResponse
    // NEVER returns a falsy value, so this always did JSON.parse(object) -> throw ->
    // catch -> {raw}. The whole design phase output was discarded on every run.
    const uiDesign = robustJSONParse(uiDesignRaw);
    if (uiDesign && typeof uiDesign === 'object') {
      this.uiDesign = uiDesign;
      this.speak('ui_designer', 'coder', `Design is ready! ${this.uiDesign.pages?.length || 0} pages designed with ${this.uiDesign.component_tree?.length || 0} components.`);
    } else {
      this.log(`${this.colors.red}⚠️ UI Design could not be parsed as JSON — keeping the raw text only.${this.colors.reset}`);
      this.uiDesign = { raw: typeof uiDesignRaw === 'string' ? uiDesignRaw : '' };
    }

    const backendDesign = robustJSONParse(backendDesignRaw);
    if (backendDesign && typeof backendDesign === 'object') {
      this.backendDesign = backendDesign;
      const endpointCount = this.backendDesign.api?.endpoints?.length || 0;
      const tableCount = this.backendDesign.database?.schema?.length || 0;
      this.speak('backend_designer', 'coder', `Backend design ready! ${endpointCount} API endpoints, ${tableCount} database tables.`);
    } else {
      this.log(`${this.colors.red}⚠️ Backend Design could not be parsed as JSON — keeping the raw text only.${this.colors.reset}`);
      this.backendDesign = { raw: typeof backendDesignRaw === 'string' ? backendDesignRaw : '' };
    }

    this.log(`${this.colors.green}✅ Design Phase complete!${this.colors.reset}`);
  }

  /**
   * Mevcut projedeki UI dosyalarını tara (HTML, CSS, JS, React bileşenleri)
   */
  async _detectExistingUI(blueprint) {
    try {
      const projectFiles = await fs.readdir(this.projectPath).catch(() => []);
      if (projectFiles.length === 0) return null;

      // UI ile ilgili dosyaları ara
      const uiFiles = [];
      for (const file of projectFiles) {
        const ext = path.extname(file).toLowerCase();
        if (['.html', '.htm', '.css', '.scss', '.less', '.jsx', '.tsx', '.vue', '.svelte'].includes(ext)) {
          const content = await fs.readFile(path.join(this.projectPath, file), 'utf-8').catch(() => null);
          if (content && content.length > 100) {
            uiFiles.push({ name: file, content: content.slice(0, 5000) }); // İlk 5000 karakter
          }
        }
      }

      if (uiFiles.length === 0) return null;

      this.log(`${this.colors.blue}🎨 Existing UI detected: ${uiFiles.map(f => f.name).join(', ')}${this.colors.reset}`);
      return JSON.stringify(uiFiles);
    } catch (e) {
      this.log(`${this.colors.dim}⚠️ UI detection skipped: ${e.message}${this.colors.reset}`);
      return null;
    }
  }

  async initializeFactory(blueprint) {
    this.log('🏭 Initializing Macro-to-Micro Factory...');
    this.todoPath = path.join(this.projectPath, 'TODO.md');
    
    // Split macro steps into micro tasks
    const phases = Array.isArray(blueprint?.execution_steps) ? blueprint.execution_steps : [];
    this.allTasks = [];
    // Fresh run: nothing is completed yet (TODO.md must not claim otherwise).
    this.completedTaskIds = new Set();
    
    for (const phase of phases) {
      // execution_steps string array olabilir (singlePassAnalysis) veya object array (runShardedAnalysis)
      if (typeof phase === 'string') {
        // String format: her adımı direkt bir atomic task yap
        this.allTasks.push(TaskSplitter.createAtomicTask(phase, blueprint.architecture, 'logic'));
      } else if (phase && typeof phase === 'object') {
        // Object format: { name, tasks } — `tasks` may be missing, a string, or a list.
        const rawTasks = phase.tasks;
        const phaseTasks = Array.isArray(rawTasks) ? rawTasks : (typeof rawTasks === 'string' ? rawTasks : []);
        const split = TaskSplitter.splitPhaseIntoTasks(
          typeof phase.name === 'string' ? phase.name : 'Phase',
          phaseTasks,
          blueprint.architecture
        );
        this.allTasks.push(...(Array.isArray(split?.tasks) ? split.tasks : []));
      }
    }
    
    // Eğer hala task yoksa, blueprint'teki execution_steps string'lerini direkt task yap
    if (this.allTasks.length === 0 && phases.length > 0) {
      for (const step of phases) {
        const stepText = typeof step === 'string' ? step : (step.name || JSON.stringify(step));
        this.allTasks.push(TaskSplitter.createAtomicTask(stepText, blueprint.architecture, 'logic'));
      }
    }
    
    // Son çare: blueprint boşsa bile en az 1 task olsun
    if (this.allTasks.length === 0) {
      const fallbackTask = TaskSplitter.createAtomicTask(
        `Implement: ${blueprint.project_name || 'Project'}`,
        blueprint.architecture,
        'logic'
      );
      this.allTasks.push(fallbackTask);
    }
    
    await this.updateTodoFile(0);
    this.log(`📝 TODO.md created with ${this.allTasks.length} micro-tasks.`);
  }

  async executeAtomicLoop(blueprint) {
    // Task yoksa direkt boş dön — QA fazı gereksiz API çağrısı yapmasın
    if (!this.allTasks || this.allTasks.length === 0) {
      this.log('⚠️ No micro-tasks to execute.');
      return [];
    }
    this.log(`\n${this.colors.bright}${this.colors.magenta}🏭 Micro-Task Factory Started!${this.colors.reset}`);
    const allCodeFiles = [];
    const total = this.allTasks.length;
    const BATCH_SIZE = 3;

    // Stack özetini bir kere hesapla — her task için tekrar gerekmez
    const archSummary = blueprint.project_name
      ? `Project: ${blueprint.project_name} | Stack: ${(blueprint.tech_stack || []).join(', ')}`
      : '';

    for (let batchStart = 0; batchStart < total; batchStart += BATCH_SIZE) {
        const batch = this.allTasks.slice(batchStart, batchStart + BATCH_SIZE);
        const batchEnd = Math.min(batchStart + batch.length, total);

        // Progress Bar (batch bazında)
        const progress = Math.round((batchEnd / total) * 100);
        const barSize = 20;
        const filledSize = Math.round((barSize * batchEnd) / total);
        const bar = '█'.repeat(filledSize) + '░'.repeat(barSize - filledSize);

        console.log(`\n${this.colors.cyan}[TASK ${batchStart+1}-${batchEnd}/${total}] [${bar}] ${progress}%${this.colors.reset}`);
        console.log(`${this.colors.yellow}🚀 Batch: ${this.colors.bright}${batch.map(t => t.title).join(' | ')}${this.colors.reset}`);

        this.speak('coder', 'architect', `Received ${batch.length} tasks! Working on them in parallel.`);
        this.thinking('coder', `implementing ${batch.length} tasks in parallel`);

        // === PARALEL: Batch'teki tüm task'ları aynı anda çalıştır ===
        const results = await Promise.all(batch.map(task =>
            this.coder.think({
                task: task.prompt,
                stack: blueprint.tech_stack,
                design: archSummary,
                uiDesign: this.uiDesign || null,
                backendDesign: this.backendDesign || null,
                // Without this the coder never sees the measured project conventions
                // (memory/style-profile.js) — the style block only renders when a
                // project path reaches the agent.
                projectPath: this.projectPath
            })
        ));

        const allParsed = results.map((r, index) =>
            this.parseAgentResponse(r, `coder task "${batch[index]?.title || index + 1}"`)
        );

        // === FEEDBACK: Paralel task'lardan sadece İLK feedback işlenir ===
        // (race condition'u önlemek için — blueprint aynı anda iki kere revize edilemez)
        const feedbackEntry = allParsed.find(p => p.feedback && p.feedback.target === 'architect');
        if (feedbackEntry && this.feedbackCycles < this.config.maxFeedbackCycles) {
            this.speak('coder', 'architect', `Wait Archie, I found an issue: ${feedbackEntry.feedback.issue}. I need you to revise the ${feedbackEntry.feedback.required_change}.`);
            this.feedbackCycles++;

            const revisionPrompt = `REVISION REQUESTED BY CODER: ${feedbackEntry.feedback.issue}\nREQUIRED CHANGE: ${feedbackEntry.feedback.required_change}\nORIGINAL DESIGN CONTEXT: ${JSON.stringify(blueprint.architecture)}`;
            this.thinking('architect', 'revising blueprint');
            const revisedRaw = await this.architect.singlePassAnalysis(revisionPrompt, {});
            // Normalise: a revision reply without `architecture` used to set blueprint.architecture
            // to undefined and break every later task that read it.
            const newBlueprint = this._normalizeBlueprint(revisedRaw, feedbackEntry.feedback.required_change || '');

            this.currentBlueprint = newBlueprint;
            blueprint.architecture = newBlueprint.architecture;

            this.speak('architect', 'coder', `Good catch, Codey! I've revised the architecture. You can proceed now.`);
        }

        // === PARALEL: Tüm dosyaları aynı anda yaz ===
        // BUG FIX 1: `savePromises.length` was printed as "file(s) created" while saveFile
        // swallowed every error -> failed writes were reported as success. Count real writes.
        // BUG FIX 2: parallel tasks in one batch routinely return the SAME path (three tasks
        // -> three writes of selam.js -> "3 file(s) written" for one file). Dedupe must happen
        // ACROSS the batch, not inside a single task's file list.
        const perTaskFiles = allParsed.map((parsed, index) => {
            const task = batch[index];
            return {
                task,
                files: this._validateFiles(parsed.files, `coder task "${task?.title || index + 1}"`),
            };
        });

        // One entry per target path across the whole batch; the last writer wins.
        const byPath = new Map();
        let duplicates = 0;
        for (const { files } of perTaskFiles) {
            for (const file of files) {
                const key = file.fileName.replace(/^\.?[\\/]+/, '');
                if (byPath.has(key)) duplicates++;
                byPath.set(key, file);
            }
        }
        const uniqueFiles = [...byPath.values()];
        if (duplicates > 0) {
            this.log(
                `${this.colors.yellow}⚠ ${duplicates} duplicate file target(s) in this batch — writing each path once${this.colors.reset}`
            );
        }

        const outcomes = await Promise.all(uniqueFiles.map((file) => this.saveFile(file)));
        const written = [];
        const failed = [];
        for (let i = 0; i < outcomes.length; i++) {
            if (outcomes[i].ok) written.push({ ...uniqueFiles[i], path: outcomes[i].path });
            else failed.push({ fileName: uniqueFiles[i].fileName, error: outcomes[i].error });
        }
        const writtenNames = new Set(written.map((f) => f.fileName));

        let batchWritten = written.length;
        const batchFailed = failed;
        this.writeStats.attempted += uniqueFiles.length;
        this.writeStats.succeeded += written.length;
        this.writeStats.failed.push(...failed);

        for (const file of written) {
            const existingIndex = allCodeFiles.findIndex(f => f.fileName === file.fileName);
            if (existingIndex >= 0) allCodeFiles[existingIndex] = file;
            else allCodeFiles.push(file);
        }

        for (const { task, files } of perTaskFiles) {
            // TODO.md: tick only tasks whose own files actually landed on disk.
            const taskWrote = files.some((f) => writtenNames.has(f.fileName));
            if (taskWrote && task?.id) {
                this.completedTaskIds.add(task.id);
            } else if (task) {
                this.log(`${this.colors.yellow}⚠️ Task "${task.title}" wrote no file — left unticked.${this.colors.reset}`);
            }
        }


        // TODO.md'yi batch sonunda bir kere güncelle (her task'ta değil)
        await this.updateTodoFile();

        console.log(`${this.colors.green}✔ Batch done! ${batchWritten} file(s) written${batchFailed.length > 0 ? `, ${batchFailed.length} failed` : ''}.${this.colors.reset}`);
        for (const failure of batchFailed) {
            this.log(`${this.colors.red}❌ Write failed: ${failure.fileName} — ${failure.error}${this.colors.reset}`);
        }
    }

    // 4. QA & Correction Phase
    await this.qaPhase(allCodeFiles);

    return allCodeFiles;
  }

  async selfHealPhase(files) {
    this.log(`${this.colors.yellow}🔍 Running Swarm Health Check...${this.colors.reset}`);
    const list = Array.isArray(files) ? files : [];
    for (const file of list) {
        // file.fileName was dereferenced unguarded -> path.join TypeError on a bad entry.
        const entry = this._coerceFileEntry(file);
        if (!entry) {
            this.log(`${this.colors.red}❌ Skipping invalid file entry in health check: ${JSON.stringify(file)?.slice(0, 120)}${this.colors.reset}`);
            continue;
        }
        const safe = resolveSafePath(entry.fileName.replace(/^[\\/]+/, ''), { root: this.projectPath });
        if (!safe.ok) {
            this.log(`${this.colors.red}❌ Refusing to health-check ${entry.fileName}: ${safe.reason}${this.colors.reset}`);
            continue;
        }
        try {
            await fs.access(safe.path);
        } catch (e) {
            this.log(`${this.colors.red}❌ Missing File Detected: ${entry.fileName}. Recreating from the generated content...${this.colors.reset}`);
            const outcome = await this.saveFile(entry); // Force rewrite/recreate
            if (!outcome.ok) {
                this.log(`${this.colors.red}❌ Recreate FAILED for ${entry.fileName}: ${outcome.error}${this.colors.reset}`);
            }
        }
    }
  }

  /**
   * 🔍 FINAL INTEGRITY GATE — Tüm dosyaları kalite, UI bütünlüğü ve tutarlılık için denetler.
   * 1. Aşama: Regex kontroller (boş dosya, eksik etiket, kırık referans)
   * 2. Aşama: LLM ile kapsamlı kalite incelemesi (UI bütünlüğü, cross-file tutarlılık)
   * 3. Aşama: Otomatik düzeltme
   */
  async finalIntegrityGate(codeFiles, blueprint) {
    const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));
    if (files.length === 0) {
      this.log(`${this.colors.yellow}⚠️ Integrity Gate skipped: no valid files to validate.${this.colors.reset}`);
      return { fixed: false, outcome: 'no-files', issues: [], fixedFiles: [], failures: [] };
    }

    this.log(`${this.colors.magenta}🔍 Final Integrity Gate: Validating ${files.length} files...${this.colors.reset}`);

    // === AŞAMA 1: Regex kontroller (hızlı, API gerektirmez) ===
    const regexIssues = this._runRegexChecks(files);
    const fixResults = [];
    
    if (regexIssues.length > 0) {
      this.log(`${this.colors.yellow}⚠️ Integrity Gate (Phase 1) found ${regexIssues.length} issue(s):${this.colors.reset}`);
      for (const issue of regexIssues) {
        const color = issue.severity === 'HIGH' ? this.colors.red : this.colors.yellow;
        this.log(`${color}[${issue.severity}] ${issue.file}: ${issue.issue}${this.colors.reset}`);
      }
      
      // HIGH severity regex sorunlarını hemen düzelt
      const highRegexIssues = regexIssues.filter(i => i.severity === 'HIGH');
      if (highRegexIssues.length > 0) {
        const result = await this._fixHighIssues(highRegexIssues, files);
        fixResults.push(result);
        this._logFixOutcome('Phase 1', result);
      }
    } else {
      this.log(`${this.colors.green}✅ Phase 1 (Regex) passed.${this.colors.reset}`);
    }

    // === AŞAMA 2: LLM ile kapsamlı kalite incelemesi ===
    this.log(`${this.colors.magenta}🔍 Phase 2: LLM-powered quality review...${this.colors.reset}`);
    const llmIssues = await this._llmQualityReview(files, blueprint);
    
    if (llmIssues.length > 0) {
      this.log(`${this.colors.yellow}⚠️ Integrity Gate (Phase 2) found ${llmIssues.length} issue(s):${this.colors.reset}`);
      for (const issue of llmIssues) {
        this.log(`${this.colors.red}[${issue.severity}] ${issue.file}: ${issue.issue}${this.colors.reset}`);
      }
      
      const highLlmIssues = llmIssues.filter(i => i.severity === 'HIGH');
      if (highLlmIssues.length > 0) {
        const result = await this._fixHighIssues(highLlmIssues, files);
        fixResults.push(result);
        this._logFixOutcome('Phase 2', result);
      }
    } else {
      this.log(`${this.colors.green}✅ Phase 2 (LLM Review) passed — project is production-ready!${this.colors.reset}`);
    }

    // Report what the fix passes ACTUALLY did. Previously the return value was
    // `some(issue => severity === 'HIGH')`, i.e. true whenever issues existed, which is
    // why the caller printed "Integrity fixes applied" even when nothing was written.
    const fixedFiles = fixResults.flatMap(r => r.fixedFiles || []);
    const failures = fixResults.flatMap(r => r.failures || []);
    const outcomes = fixResults.map(r => r.outcome);
    let outcome;
    if (outcomes.includes('fixed')) outcome = 'fixed';
    else if (outcomes.includes('error')) outcome = 'error';
    else if (outcomes.includes('not-fixed')) outcome = 'not-fixed';
    else outcome = 'no-issues';

    const reason = fixResults.find(r => r.reason)?.reason || (outcome === 'no-issues' ? 'no HIGH severity issues' : 'no files were rewritten');
    return { fixed: outcome === 'fixed', outcome, reason, issues: [...regexIssues, ...llmIssues], fixedFiles, failures };
  }

  _logFixOutcome(phase, result) {
    if (result.outcome === 'fixed') {
      this.log(`${this.colors.green}✅ ${phase} fixes applied (${result.fixedFiles.length} file(s)).${this.colors.reset}`);
    } else if (result.outcome === 'error') {
      this.log(`${this.colors.red}⚠️ ${phase} fix pass failed: ${result.reason}. Files were left untouched.${this.colors.reset}`);
    } else {
      this.log(`${this.colors.yellow}⚠️ ${phase} fixes NOT applied: ${result.reason}.${this.colors.reset}`);
    }
  }

  /**
   * Regex tabanlı hızlı kontroller (API çağrısı yok)
   */
  _runRegexChecks(codeFiles) {
    const issues = [];
    const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));
    // fileName/content used to be dereferenced raw: an entry without fileName threw
    // `Cannot read properties of undefined (reading 'endsWith')`.
    const htmlFiles = files.filter(f => /\.html?$/i.test(f.fileName));
    const cssFiles = files.filter(f => /\.css$/i.test(f.fileName));
    const jsFiles = files.filter(f => /\.js$/i.test(f.fileName));

    // HTML kontrolleri
    for (const html of htmlFiles) {
      if (!html.content || html.content.trim().length < 50) {
        issues.push({ file: html.fileName, issue: 'HTML içeriği çok kısa veya boş', severity: 'HIGH' });
        continue;
      }
      if (!html.content.includes('<!DOCTYPE html>') && !html.content.includes('<!doctype html>')) {
        issues.push({ file: html.fileName, issue: 'DOCTYPE bildirimi eksik', severity: 'MEDIUM' });
      }
      if (!html.content.includes('<html')) {
        issues.push({ file: html.fileName, issue: '<html> etiketi eksik', severity: 'HIGH' });
      }
      if (!html.content.includes('<head')) {
        issues.push({ file: html.fileName, issue: '<head> bölümü eksik', severity: 'MEDIUM' });
      }
      if (!html.content.includes('<body')) {
        issues.push({ file: html.fileName, issue: '<body> etiketi eksik', severity: 'HIGH' });
      }
      // Referans kontrolü
      const cssRefs = [...html.content.matchAll(/<link[^>]*href=["']([^"']+\.css)["']/gi)];
      const jsRefs = [...html.content.matchAll(/<script[^>]*src=["']([^"']+\.js)["']/gi)];
      for (const [, ref] of [...cssRefs, ...jsRefs]) {
        const refName = String(ref).split('/').pop();
        const exists = files.some(f => f.fileName.endsWith(refName));
        if (!exists) {
          issues.push({ file: html.fileName, issue: `Referans verilen dosya bulunamadı: ${ref}`, severity: 'HIGH' });
        }
      }
    }

    // CSS kontrolleri
    for (const css of cssFiles) {
      if (!css.content || css.content.trim().length < 20) {
        issues.push({ file: css.fileName, issue: 'CSS içeriği çok kısa veya boş', severity: 'HIGH' });
      } else if (css.content.trim().split('{').length < 3) {
        issues.push({ file: css.fileName, issue: 'CSS çok az kural içeriyor', severity: 'MEDIUM' });
      }
    }

    // JS kontrolleri
    for (const js of jsFiles) {
      if (!js.content || js.content.trim().length < 30) {
        issues.push({ file: js.fileName, issue: 'JS içeriği çok kısa veya boş', severity: 'HIGH' });
      } else {
        const hasFunction = js.content.includes('function ') || js.content.includes('=>') || js.content.includes('addEventListener');
        const hasDOMRef = js.content.includes('document.') || js.content.includes('window.') || js.content.includes('$(');
        if (!hasFunction && !hasDOMRef) {
          issues.push({ file: js.fileName, issue: 'JS dosyasında fonksiyon veya DOM etkileşimi yok', severity: 'MEDIUM' });
        }
      }
    }

    return issues;
  }

  /**
   * LLM ile kapsamlı kalite incelemesi — tüm dosyaları okur, UI bütünlüğünü ve 
   * cross-file tutarlılığı denetler.
   */
  async _llmQualityReview(codeFiles, blueprint) {
    try {
      const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));
      // Dosya içeriklerini özetle (token sınırına takılmamak için her dosyadan ilk 1000 karakter)
      const fileSummary = files.map(f => {
        const content = f.content || '';
        const preview = content.length > 1000 ? content.slice(0, 1000) + '\n...(truncated)' : content;
        return `=== ${f.fileName} ===\n${preview}`;
      }).join('\n\n---\n\n');

      const reviewPrompt = `You are a Senior QA Engineer. Review this complete project and determine if it's PRODUCTION-READY.

PROJECT: ${blueprint?.project_name || 'Unnamed'}
STACK: ${this._coerceStringList(blueprint?.tech_stack).join(', ')}

ALL FILES:
${fileSummary}

EVALUATE THESE ASPECTS:
1. **UI COMPLETENESS**: Is the user interface complete and polished? Any placeholder/stub content?
2. **CROSS-FILE INTEGRATION**: Does the HTML properly reference CSS and JS files? Do class names used in HTML exist in CSS?
3. **INTERACTIVITY**: Is there real JavaScript functionality (not just empty scripts)?
4. **VISUAL QUALITY**: Does it have proper styling (animations, colors, layout)?
5. **PRODUCTION READINESS**: Would an end user see this as a complete, working product?

Return ONLY valid JSON:
{
  "status": "PASS" | "FAIL",
  "issues": [
    { "file": "filename", "issue": "description", "severity": "HIGH" | "MEDIUM" | "LOW", "fix_suggestion": "how to fix" }
  ],
  "summary": "Overall assessment in 1-2 sentences"
}

If status is PASS, return empty issues array.`;

      const response = await callAI(reviewPrompt);
      const parsed = robustJSONParse(response);

      if (parsed && Array.isArray(parsed.issues)) {
        // Normalise: severity may come back lowercase or as a non-string.
        return parsed.issues
          .filter(i => i && typeof i === 'object')
          .map(i => ({
            file: typeof i.file === 'string' ? i.file : '(unknown)',
            issue: String(i.issue ?? 'unspecified issue'),
            severity: String(i.severity ?? '').toUpperCase(),
            fix_suggestion: i.fix_suggestion || i.fix || ''
          }))
          .filter(i => i.severity === 'HIGH' || i.severity === 'MEDIUM');
      }
      return [];
    } catch (e) {
      this.log(`${this.colors.yellow}⚠️ LLM review failed: ${e.message}. Skipping Phase 2.${this.colors.reset}`);
      return [];
    }
  }

  /**
   * HIGH severity sorunları LLM ile düzeltir.
   *
   * Returns an explicit outcome object instead of a bare boolean:
   *   { outcome: 'fixed'|'not-fixed'|'error'|'no-issues', reason, fixedFiles[], failures[] }
   * `callAI` is a network call: without the try/catch any provider error rejected and
   * killed the entire run AFTER every file had already been generated.
   */
  async _fixHighIssues(issues, codeFiles) {
    const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));
    const highIssues = (Array.isArray(issues) ? issues : [])
      .filter(i => i && String(i.severity ?? '').toUpperCase() === 'HIGH');
    if (highIssues.length === 0) {
      return { outcome: 'no-issues', reason: 'no HIGH severity issues', fixedFiles: [], failures: [] };
    }

    this.log(`${this.colors.magenta}🛠️ Fixing ${highIssues.length} HIGH severity issue(s)...${this.colors.reset}`);
    
    const fileSummary = files.map(f => 
      `=== ${f.fileName} ===\n${(f.content || '').slice(0, 800)}${(f.content || '').length > 800 ? '\n...(truncated)' : ''}`
    ).join('\n\n');

    const fixPrompt = `You are a Principal Software Engineer. Fix the following HIGH severity issues in this project.

ISSUES TO FIX:
${highIssues.map(i => `- ${i.file}: ${i.issue}`).join('\n')}

ALL FILES:
${fileSummary}

TASK: Return ONLY valid JSON with the FIXED files:
{
  "files": [
    { "fileName": "path/to/file.ext", "content": "fixed full content here..." }
  ]
}

Rules:
- Fix ALL issues above completely — no placeholders, no stubs
- Keep existing working code intact
- Make the UI production-ready, polished, and complete
- Return ONLY files that need changes`;

    try {
      const fixResponse = await callAI(fixPrompt);
      const fixedData = this.parseAgentResponse(fixResponse, 'integrity fix pass');
      const fixFiles = this._validateFiles(fixedData.files, 'integrity fix pass');

      if (fixFiles.length === 0) {
        const reason = fixedData.parseError
          ? `model reply was not parseable JSON (${fixedData.parseError})`
          : 'model returned no valid files';
        return { outcome: 'not-fixed', reason, fixedFiles: [], failures: [] };
      }

      const outcomes = await Promise.all(fixFiles.map(file => this.saveFile(file)));
      const fixedFiles = [];
      const failures = [];
      for (let i = 0; i < outcomes.length; i++) {
        if (outcomes[i].ok) {
          fixedFiles.push(fixFiles[i].fileName);
          const existing = files.find(f => f.fileName === fixFiles[i].fileName);
          if (existing) existing.content = fixFiles[i].content;
        } else {
          failures.push({ fileName: fixFiles[i].fileName, error: outcomes[i].error });
        }
      }

      this.writeStats.attempted += outcomes.length;
      this.writeStats.succeeded += fixedFiles.length;
      this.writeStats.failed.push(...failures);

      if (fixedFiles.length === 0) {
        return { outcome: 'not-fixed', reason: `all ${failures.length} fix write(s) failed`, fixedFiles, failures };
      }
      this.log(`${this.colors.green}✅ ${fixedFiles.length} file(s) fixed.${this.colors.reset}`);
      return { outcome: 'fixed', reason: null, fixedFiles, failures };
    } catch (e) {
      // Never let a provider error kill the run after files exist on disk.
      this.log(`${this.colors.red}⚠️ Integrity fix pass aborted: ${e.message}. Generated files remain as-is.${this.colors.reset}`);
      return { outcome: 'error', reason: e.message, fixedFiles: [], failures: [] };
    }
  }

  async updateTodoFile(completedCount = null) {
    if (!this.todoPath) return;
    let content = `# Project Development TODO\n\n`;
    let cliTodo = `${this.colors.dim}--- Live Progress ---\n${this.colors.reset}`;

    const tasks = Array.isArray(this.allTasks) ? this.allTasks : [];
    const explicitCount = Number.isInteger(completedCount) ? completedCount : null;

    tasks.forEach((t, i) => {
        // BUG FIX: `[x]` used to mean "index < batchEnd", i.e. every task in a processed
        // batch was ticked even when the coder returned nothing and no file was written.
        // Now a task is ticked only when it actually produced a written file.
        const done = this.completedTaskIds.has(t.id) || (explicitCount !== null && i < explicitCount);
        const status = done ? '✔' : ' ';
        const color = done ? this.colors.green : this.colors.dim;
        
        content += `${done ? '[x]' : '[ ]'} Task ${i+1}: ${t.title}\n`;
        if (i >= (explicitCount ?? 0) - 1 && i <= (explicitCount ?? 0) + 2) {
             cliTodo += `${color}[${status}] Task ${i+1}: ${t.title}${this.colors.reset}\n`;
        }
    });

    await fs.writeFile(this.todoPath, content);
  }

  getStepContext(step, blueprint) {
    const stepText = typeof step === 'string' ? step : JSON.stringify(step ?? '');
    const stepLower = stepText.toLowerCase();
    // tech_stack entries may be objects/numbers; `t.toLowerCase()` threw on those.
    const techStack = this._coerceStringList(blueprint?.tech_stack);

    if (stepLower.includes('veritabanı') || stepLower.includes('database') || stepLower.includes('schema')) {
      return {
        layer: 'database',
        config: blueprint?.architecture?.database || {},
        techStack: techStack.filter(t =>
          ['prisma', 'typeorm', 'sequelize', 'postgresql', 'mysql', 'mongodb'].some(db =>
            t.toLowerCase().includes(db)
          )
        )
      };
    }

    if (stepLower.includes('backend') || stepLower.includes('api') || stepLower.includes('servis')) {
      return {
        layer: 'backend',
        config: blueprint?.architecture?.backend || {},
        database: blueprint?.architecture?.database || {},
        techStack: techStack.filter(t =>
          ['next', 'express', 'fastify', 'node'].some(be =>
            t.toLowerCase().includes(be)
          )
        )
      };
    }

    if (stepLower.includes('frontend') || stepLower.includes('ui') || stepLower.includes('komponent')) {
      return {
        layer: 'frontend',
        config: blueprint?.architecture?.frontend || {},
        techStack: techStack.filter(t =>
          ['react', 'next', 'vue', 'tailwind', 'css'].some(fe =>
            t.toLowerCase().includes(fe)
          )
        )
      };
    }

    return {
      layer: 'general',
      fullBlueprint: blueprint
    };
  }

  /**
   * Parse an agent reply into a structured object.
   *
   * BUG FIX: on parse failure this used to return `{ files: [], feedback: null }` with NO
   * `status`, so `report.status === 'FAIL'` was false for an unparseable QA audit and the
   * run announced "All systems go!" with a hardcoded 10/10. An unparseable reply is now
   * explicitly UNKNOWN and carries the reason, so it can never be mistaken for a pass.
   */
  parseAgentResponse(response, context = 'agent response') {
    if (!response || typeof response !== 'string') {
      this.log(`⚠️ ${context} was empty or not a string — treated as UNKNOWN (not a pass).`);
      return {
        files: [], feedback: null, status: 'UNKNOWN', issues: [],
        qualityScore: null, parsed: false, parseError: 'empty or non-string response'
      };
    }

    const parsed = robustJSONParse(response);
    if (parsed === null || parsed === undefined) {
      const snippet = response.slice(0, 200).replace(/\s+/g, ' ');
      this.log(`⚠️ ${context} could not be parsed as JSON — treated as UNKNOWN (not a pass): ${snippet}`);
      return {
        files: [], feedback: null, status: 'UNKNOWN', issues: [],
        qualityScore: null, parsed: false, parseError: `unparseable model output: ${snippet}`
      };
    }

    // Handle both new format { files, feedback } and old format [ files ]
    if (Array.isArray(parsed)) {
      return { files: parsed, feedback: null, status: 'UNKNOWN', issues: [], qualityScore: null, parsed: true, parseError: null };
    }

    if (typeof parsed !== 'object') {
      return {
        files: [], feedback: null, status: 'UNKNOWN', issues: [],
        qualityScore: null, parsed: false, parseError: `model returned a ${typeof parsed}, not an object`
      };
    }

    const rawStatus = parsed.status;
    const status = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : 'UNKNOWN';

    return {
      files: parsed.files ?? [],
      feedback: parsed.feedback ?? null,
      status,
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      qualityScore: this._coerceScore(parsed.overall_quality_score ?? parsed.overallQualityScore ?? parsed.quality_score),
      summary: typeof parsed.summary === 'string' ? parsed.summary : null,
      parsed: true,
      parseError: null
    };
  }

  _coerceScore(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  /**
   * Coerce one model-supplied file entry into `{ fileName, content }`, or null.
   *
   * Model output arrives in several shapes and each of them used to crash the run:
   *   - `parsed.files` as an object map  -> "not iterable"
   *   - an entry without `fileName`       -> `path.join` TypeError
   *   - `content` as an object            -> wrote "[object Object]" / threw on write
   */
  _coerceFileEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const rawName = entry.fileName ?? entry.file_name ?? entry.filename ?? entry.path ?? entry.name;
    if (typeof rawName !== 'string' || rawName.trim() === '') return null;
    const content = entry.content ?? entry.code ?? entry.contents ?? entry.fileContent;
    if (typeof content !== 'string') return null;
    return { ...entry, fileName: rawName.trim(), content };
  }

  /**
   * Validate a `files` payload and report every rejected entry out loud, instead of
   * letting an invalid entry blow up later inside saveFile / endsWith / path.join.
   */
  _validateFiles(files, sourceLabel = 'agent output') {
    let list = [];
    if (Array.isArray(files)) {
      list = files;
    } else if (files && typeof files === 'object') {
      // { "src/app.js": "content" } — the shape that made `for..of` throw "not iterable".
      list = Object.entries(files).map(([fileName, value]) => {
        if (typeof value === 'string') return { fileName, content: value };
        if (value && typeof value === 'object') return { fileName, content: value.content ?? value.code };
        return { fileName, content: value };
      });
    }

    const valid = [];
    const invalid = [];
    for (const entry of list) {
      const coerced = this._coerceFileEntry(entry);
      if (coerced) valid.push(coerced);
      else invalid.push(entry);
    }

    if (invalid.length > 0) {
      const preview = invalid
        .slice(0, 3)
        .map(entry => {
          try {
            return JSON.stringify(entry)?.slice(0, 80) ?? String(entry);
          } catch {
            return String(entry);
          }
        })
        .join(' | ');
      this.log(`${this.colors.red}⚠️ ${invalid.length} invalid file entry(ies) from ${sourceLabel} skipped (expected { fileName: string, content: string }): ${preview}${this.colors.reset}`);
    }

    return valid;
  }

  /**
   * Write one generated file inside the project root.
   *
   * Returns `{ ok, fileName, path?, error? }` because the caller has to know whether the
   * write really happened — the previous version swallowed every error and the caller
   * printed `savePromises.length` (attempts) as "file(s) created".
   */
  async saveFile(file) {
    const entry = this._coerceFileEntry(file);
    if (!entry) {
      const label = (file && typeof file === 'object' && typeof file.fileName === 'string') ? file.fileName : '(invalid entry)';
      this.log(`${this.colors.red}❌ Refusing to write ${label}: entry must be { fileName: string, content: string }.${this.colors.reset}`);
      return { ok: false, fileName: label, error: 'invalid file entry' };
    }

    // 1. LLMs hallucinate absolute paths ("/src/app.js", "C:\tmp\app.js"): treat them as relative.
    const relativePath = entry.fileName
      .replace(/^[\\\/]+/, '') // Remove leading slashes
      .replace(/^[a-zA-Z]:[\\\/]*/, ''); // Remove drive letter if present (e.g. C:/)

    // 2. Prove the resolved path stays inside the project. `path.join(projectPath, '../../x')`
    //    used to write outside the project (traversal), because nothing checked containment.
    const safe = resolveSafePath(relativePath, { root: this.projectPath });
    if (!safe.ok) {
      this.log(`${this.colors.red}❌ Refusing to write ${entry.fileName}: ${safe.reason}${this.colors.reset}`);
      return { ok: false, fileName: entry.fileName, error: safe.reason };
    }

    try {
      await fs.mkdir(path.dirname(safe.path), { recursive: true });
      await writeFileContent(relativePath, entry.content, { root: this.projectPath });
      this.log(`✅ Written: ${safe.path}`);
      return { ok: true, fileName: entry.fileName, path: safe.path };
    } catch (err) {
      this.log(`${this.colors.red}❌ Failed to write ${entry.fileName}: ${err.message}${this.colors.reset}`);
      return { ok: false, fileName: entry.fileName, error: err.message };
    }
  }

  async verificationPhase(codeFiles) {
    const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));
    const mainFile = files.find(f =>
      /\.(js|ts|php)$/i.test(f.fileName)
    ) || files[0];

    if (!mainFile) return { verified: false, reason: 'no files to verify' };

    let verified = false;
    let attempts = 0;

    while (!verified && attempts < this.config.maxRetries) {
      const lang = /\.php$/i.test(mainFile.fileName) ? 'php' : 'javascript';

      this.log(`📦 Verifying ${mainFile.fileName} in Sandbox...`);
      const execution = await this.sandbox.execute(mainFile.content, lang);

      if (execution.success) {
        this.log('✅ Sandbox verification PASSED.');
        verified = true;
      } else {
        this.log(`❌ Sandbox verification FAILED: ${String(execution.stderr || '').slice(0, 200)}...`);
        this.log('🔄 Coder is fixing the code...');

        const fixedResponse = await this.coder.think({
          task: 'Fix compilation/runtime error',
          design: `Error: ${execution.stderr}\n\nPrevious Code:\n${mainFile.content}`
        });

        const fixedData = this.parseAgentResponse(fixedResponse, 'verification fix');
        // Validate every entry and count real writes (saveFile no longer swallows errors).
        const fixFiles = this._validateFiles(fixedData.files, 'verification fix');
        const outcomes = await Promise.all(fixFiles.map(f => this.saveFile(f)));
        for (let i = 0; i < outcomes.length; i++) {
          if (!outcomes[i].ok) continue;
          const original = mainFile.fileName === fixFiles[i].fileName
            ? mainFile
            : files.find(cf => cf.fileName === fixFiles[i].fileName);
          if (original) original.content = fixFiles[i].content;
        }
        const written = outcomes.filter(o => o.ok).length;
        this.log(`🔧 Verification fix wrote ${written}/${outcomes.length} file(s).`);
      }
      attempts++;
    }

    return { verified, attempts };
  }

  /**
   * QA phase: audit -> fix HIGH issues -> RE-audit, bounded.
   *
   * BUG FIX: the old version ran the audit exactly once, applied fixes, printed
   * "Ready for re-audit!" and stopped. A FAIL verdict was never re-checked, so a broken
   * project was reported as finished. Now: at most `config.maxQaReaudits` re-audits and
   * the loop stops early as soon as the audit passes (or when fixing changed nothing).
   */
  async qaPhase(codeFiles) {
    this.log(`${this.colors.magenta}🧪 Starting Universal QA & Dependency Audit...${this.colors.reset}`);
    const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));

    // === PARALEL: Dependency audit + Sandbox test aynı anda çalışır ===
    this.speak('qa', 'system', `I'm launching dependency audit and sandbox test in parallel.`);
    const [missingFiles, runtimeResult] = await Promise.all([
        this._runDependencyAudit(files),
        this._runSandboxTest()
    ]);

    const runtimeLogs = runtimeResult.logs;
    const maxReaudits = Number.isInteger(this.config.maxQaReaudits) ? Math.max(0, this.config.maxQaReaudits) : 2;
    // Keep the caller's array in sync: files created here (auto-heal, QA fixes) must be
    // visible to the phases that run afterwards (final integrity gate).
    const syncBack = () => {
        if (!Array.isArray(codeFiles)) return;
        const known = new Set(codeFiles.map(f => this._normalizeRelPath(f?.fileName || '')));
        for (const file of files) {
            const key = this._normalizeRelPath(file.fileName);
            if (!known.has(key)) {
                codeFiles.push(file);
                known.add(key);
            }
        }
    };
    syncBack();
    const history = [];
    let report = null;

    for (let attempt = 0; attempt <= maxReaudits; attempt++) {
        const isReaudit = attempt > 0;
        this.thinking('qa', isReaudit ? `re-auditing (${attempt + 1}. pass)` : 'auditing code and logs');

        const payload = this._buildQaCodePayload(files);
        let rawReport;
        try {
            rawReport = await this.qa.think({
                code: payload.code,
                logs: runtimeLogs,
                stack: this._coerceStringList(this.currentBlueprint?.tech_stack)
            });
        } catch (e) {
            // A provider error is NOT a pass. Report it as UNKNOWN with the reason.
            this.log(`${this.colors.red}❌ QA auditor call failed: ${e.message}${this.colors.reset}`);
            report = {
                files: [], feedback: null, status: 'UNKNOWN', issues: [], qualityScore: null,
                parsed: false, parseError: `QA provider error: ${e.message}`
            };
            history.push(report);
            break;
        }

        report = this.parseAgentResponse(rawReport, isReaudit ? 'QA re-audit' : 'QA audit');
        history.push(report);

        if (report.status === 'PASS') {
            this.speak('qa', 'system', `All systems go! Code quality score: ${report.qualityScore ?? 'not reported'}/10. Excellent work team.`);
            break;
        }

        if (report.status !== 'FAIL') {
            // No status / unparseable: this used to fall into the "else" branch and print
            // "All systems go!" with a hardcoded 10/10. It is UNKNOWN, never a pass.
            this.speak('qa', 'system', `I could not produce a verifiable verdict (${report.parseError || 'the reply carried no status'}). Reporting UNKNOWN — this is NOT a pass.`);
            break;
        }

        this.speak('qa', 'system', `Audit failed! I found ${report.issues.length} issue(s) that need immediate attention.`);

        // INTER-AGENT FEEDBACK: QA -> Architect
        if (report.feedback && report.feedback.target === 'architect' && report.feedback.message) {
             this.speak('qa', 'architect', `Archie, we have a structural problem. ${report.feedback.message}`);
        }

        if (attempt >= maxReaudits) {
            this.speak('qa', 'system', `Re-audit budget exhausted (${maxReaudits} re-audit(s)); issues remain. Final verdict: FAIL.`);
            break;
        }

        const fixStats = await this._applyQaFixes(report, files, runtimeLogs);
        if (fixStats.fixed === 0) {
            this.speak('coder', 'qa', `I could not fix a single file (${fixStats.reason || 'no usable fix output'}). Stopping here instead of pretending the audit passed.`);
            break;
        }
        this.speak('coder', 'qa', `Fixed ${fixStats.fixed} file(s). Ready for re-audit!`);
    }

    await this.selfHealPhase(files);
    // Files created by fixes must also reach the caller (final integrity gate reads it).
    syncBack();

    const reportOut = report || {
        files: [], feedback: null, status: 'UNKNOWN', issues: [], qualityScore: null,
        parsed: false, parseError: 'QA phase produced no report'
    };
    const verdict = reportOut.status === 'PASS' ? 'PASS' : (reportOut.status === 'FAIL' ? 'FAIL' : 'UNKNOWN');
    this.qaResult = {
        verdict,
        passes: history.length,
        maxReaudits,
        report: reportOut,
        history,
        missingDependencies: [...missingFiles],
        truncatedCodePayload: this._lastQaPayloadMeta || null
    };

    if (verdict === 'PASS') {
        this.log(`${this.colors.green}✅ Universal QA Cycle Finished (PASS after ${history.length} audit pass(es)).${this.colors.reset}`);
    } else if (verdict === 'FAIL') {
        this.log(`${this.colors.red}❌ Universal QA Cycle Finished: FAIL — ${reportOut.issues.length} issue(s) still open after ${history.length} audit pass(es).${this.colors.reset}`);
    } else {
        this.log(`${this.colors.yellow}⚠️ Universal QA Cycle Finished: UNKNOWN — the audit could not be verified (${reportOut.parseError || 'no reason given'}). Treat as NOT verified.${this.colors.reset}`);
    }

    return { ...reportOut, verdict };
  }

  /**
   * Apply the QA audit's HIGH severity fixes. Returns how many FILES were really written,
   * because "I fixed it" is a claim the loop has to be able to check.
   */
  async _applyQaFixes(report, codeFiles, runtimeLogs) {
    const issues = (Array.isArray(report?.issues) ? report.issues : [])
        .filter(i => i && String(i.severity ?? '').toUpperCase() === 'HIGH');

    if (issues.length === 0) {
        return { fixed: 0, failed: 0, reason: 'audit reported FAIL but no HIGH severity issues were listed' };
    }

    const results = await Promise.all(issues.map(issue => this._applySingleQaFix(issue, codeFiles, runtimeLogs)));
    const fixed = results.filter(r => r.ok).length;
    const failures = results.filter(r => !r.ok);
    for (const failure of failures) {
        this.log(`${this.colors.red}❌ QA fix incomplete: ${failure.reason}${this.colors.reset}`);
    }
    return {
        fixed,
        failed: failures.length,
        reason: failures.length > 0 ? failures[0].reason : null,
        results
    };
  }

  async _applySingleQaFix(issue, codeFiles, runtimeLogs) {
    const issueFile = typeof issue.file === 'string' ? issue.file : '(unknown file)';
    try {
        this.speak('qa', 'coder', `Codey, there's a critical issue in ${issueFile}: ${issue.issue}. Here is the fix: ${issue.fix || issue.fix_suggestion || 'n/a'}`);
        this.thinking('coder', `applying fix for ${issueFile}`);

        const fixResponse = await this.coder.think({
            task: `Fix issue: ${issue.issue}`,
            design: `Current Code:\n${codeFiles.find(f => f.fileName === issueFile)?.content || ''}\n\nRecommended Fix: ${issue.fix || issue.fix_suggestion || ''}\n\nRuntime Logs:\n${runtimeLogs}`
        });

        const fixedData = this.parseAgentResponse(fixResponse, `QA fix for ${issueFile}`);
        const fixFiles = this._validateFiles(fixedData.files, `QA fix for ${issueFile}`);
        if (fixFiles.length === 0) {
            return { ok: false, reason: `${issueFile}: ${fixedData.parseError || 'model returned no valid files'}` };
        }

        const outcomes = await Promise.all(fixFiles.map(f => this.saveFile(f)));
        let written = 0;
        for (let i = 0; i < outcomes.length; i++) {
            const outcome = outcomes[i];
            if (!outcome.ok) {
                this.writeStats.failed.push({ fileName: fixFiles[i].fileName, error: outcome.error });
                continue;
            }
            written++;
            const original = codeFiles.find(f => f.fileName === fixFiles[i].fileName);
            if (original) original.content = fixFiles[i].content;
            else codeFiles.push({ ...fixFiles[i] });
        }
        this.writeStats.attempted += outcomes.length;
        this.writeStats.succeeded += written;

        if (written === 0) {
            return { ok: false, reason: `${issueFile}: none of ${outcomes.length} rewritten file(s) could be written` };
        }
        this.speak('coder', 'qa', `Fixed the issue in ${issueFile} (${written} file(s) written).`);
        return { ok: true, written };
    } catch (e) {
        this.log(`${this.colors.red}❌ QA fix for ${issueFile} failed: ${e.message}${this.colors.reset}`);
        return { ok: false, reason: `${issueFile}: ${e.message}` };
    }
  }

  /**
   * Build the code payload for the QA auditor.
   *
   * BUG FIX: QA used to see `codeFiles.slice(-5)` only — the rest of the project was
   * invisible. Now every file is included, each truncated to `qaMaxFileChars`, the total
   * capped at `qaMaxTotalChars`, and each truncation/omission is logged.
   */
  _buildQaCodePayload(files) {
    const maxFileChars = Number.isInteger(this.config.qaMaxFileChars) ? this.config.qaMaxFileChars : 4000;
    const maxTotalChars = Number.isInteger(this.config.qaMaxTotalChars) ? this.config.qaMaxTotalChars : 60000;

    const parts = [];
    const truncatedFiles = [];
    const omittedFiles = [];
    let used = 0;

    for (const file of (Array.isArray(files) ? files : [])) {
        const content = file.content || '';
        let chunk = content;
        let truncated = false;
        if (chunk.length > maxFileChars) {
            chunk = chunk.slice(0, maxFileChars);
            truncated = true;
        }
        let block = `// File: ${file.fileName}\n${chunk}${truncated ? '\n// ...(truncated)' : ''}`;

        if (used + block.length > maxTotalChars) {
            if (parts.length === 0) {
                // Even the first file is too big: hard-cap it rather than sending nothing.
                const allowed = Math.max(0, maxTotalChars - 40);
                block = `// File: ${file.fileName}\n${content.slice(0, allowed)}\n// ...(truncated: payload cap)`;
                truncated = true;
            } else {
                omittedFiles.push(file.fileName);
                continue;
            }
        }

        parts.push(block);
        used += block.length;
        if (truncated) truncatedFiles.push(file.fileName);
    }

    if (truncatedFiles.length > 0) {
        this.log(`${this.colors.yellow}✂️ QA payload truncated to ${maxFileChars} chars/file: ${truncatedFiles.join(', ')}${this.colors.reset}`);
    }
    if (omittedFiles.length > 0) {
        this.log(`${this.colors.red}✂️ QA payload hit the ${maxTotalChars} char cap — ${omittedFiles.length} file(s) OMITTED and therefore NOT audited: ${omittedFiles.slice(0, 10).join(', ')}${omittedFiles.length > 10 ? ' …' : ''}${this.colors.reset}`);
    }

    this._lastQaPayloadMeta = { truncatedFiles, omittedFiles, filesIncluded: parts.length, filesTotal: (Array.isArray(files) ? files.length : 0) };
    return { code: parts.join('\n\n'), truncatedFiles, omittedFiles };
  }

  /**
   * Real dependency audit.
   *
   * BUG FIX: `codeFiles.some(f => f.fileName.includes(ref) || ref.includes(f.fileName))`
   * matched almost any pair of names (e.g. ref "app.css" matched "my_app.css" and vice
   * versa), so missing files were almost never detected. It is now an exact relative-path
   * comparison after POSIX normalisation. The /g patterns are also reset per file —
   * a shared global RegExp carries `lastIndex` between `.exec()` loops, which silently
   * skips matches.
   */
  async _runDependencyAudit(codeFiles) {
    const files = (Array.isArray(codeFiles) ? codeFiles : []).filter(f => this._coerceFileEntry(f));
    const missingFiles = new Map(); // normalized ref -> Set of referencing files

    const knownPaths = new Set(files.map(f => this._normalizeRelPath(f.fileName)).filter(Boolean));

    const dependencyPatterns = [
        /href="([^"]+)"/g,                          // CSS, Links
        /src="([^"]+)"/g,                           // JS, Images, Scripts
        /import\s+[^'"]*\s+from\s+['"]([^'"]+)['"]/g, // ES6 Imports
        /require\(['"]([^'"]+)['"]\)/g,             // CommonJS
        /@import\s+(?:url\()?['"]([^'"]+)['"]/g     // CSS @import
    ];

    for (const file of files) {
        const content = file.content || '';
        if (content.trim() === '') continue;
        const filePath = this._normalizeRelPath(file.fileName);
        const fileDir = path.posix.dirname(filePath);

        for (const pattern of dependencyPatterns) {
            pattern.lastIndex = 0; // shared /g regex: state must not leak across files
            let match;
            while ((match = pattern.exec(content)) !== null) {
                // Zero-length match guard: guarantees forward progress.
                if (pattern.lastIndex === match.index) pattern.lastIndex++;

                const rawRef = String(match[1] || '').trim();
                if (!rawRef) continue;
                if (/^(?:https?:)?\/\//i.test(rawRef)) continue;
                if (/^(?:data|mailto|tel|javascript):/i.test(rawRef)) continue;
                if (rawRef.startsWith('#')) continue; // in-page anchor

                const ref = rawRef.split('?')[0].split('#')[0].trim();
                if (!ref) continue;

                // Bare module specifiers (react, fs, @scope/pkg) are not project files.
                const isRelativeRef = ref.startsWith('.') || ref.startsWith('/');
                const hasExtension = /\.[a-z0-9]{1,10}$/i.test(ref);
                if (!isRelativeRef && !hasExtension) continue;

                const cleaned = ref.replace(/^\/+/, '');
                const candidates = new Set([
                    this._normalizeRelPath(cleaned),
                    this._normalizeRelPath(fileDir && fileDir !== '.' ? path.posix.join(fileDir, cleaned) : cleaned)
                ]);

                const exists = [...candidates].some(candidate => candidate !== '' && knownPaths.has(candidate));
                if (exists) continue;

                const key = this._normalizeRelPath(cleaned) || cleaned;
                if (!missingFiles.has(key)) missingFiles.set(key, new Set());
                missingFiles.get(key).add(file.fileName);
            }
        }
    }

    if (missingFiles.size > 0) {
        for (const [ref, referrers] of missingFiles) {
            this.log(`${this.colors.red}⚠️ Missing Dependency: ${ref} (referenced by ${[...referrers].join(', ')})${this.colors.reset}`);
        }

        const missing = [...missingFiles.keys()];
        if (this.config.autoHeal === false) {
            // No fake claim: say plainly that nothing was created.
            this.log(`${this.colors.yellow}⚠️ Auto-heal is disabled (config.autoHeal=false) — ${missing.length} missing file(s) were NOT created.${this.colors.reset}`);
        } else {
            this.log(`${this.colors.yellow}🛠️ Auto-Healing ${missing.length} missing dependency(ies)...${this.colors.reset}`);
            await this._healMissingDependencies(missing, files);
        }
    }

    return new Set(missingFiles.keys());
  }

  /**
   * Actually create the missing files (ask the coder), instead of only logging
   * "Repairing: X" and creating nothing.
   */
  async _healMissingDependencies(missing, codeFiles) {
    const limit = Number.isInteger(this.config.maxAutoHealFiles) ? Math.max(0, this.config.maxAutoHealFiles) : 3;
    const toCreate = missing.slice(0, limit);
    const skipped = missing.slice(limit);
    if (skipped.length > 0) {
        this.log(`${this.colors.yellow}⚠️ Auto-heal limit (${limit}) reached — ${skipped.length} missing file(s) left UNCREATED: ${skipped.join(', ')}${this.colors.reset}`);
    }

    const created = [];
    const failed = [];

    for (const fileName of toCreate) {
        this.log(`⚡ Repairing: ${fileName}`);
        try {
            const response = await this.coder.think({
                task: `Create the missing file "${fileName}". It is referenced by other files in the project but does not exist. Write complete, working content that matches the rest of the project.`,
                stack: this._coerceStringList(this.currentBlueprint?.tech_stack),
                design: `Missing file: ${fileName}\nProject: ${this.currentBlueprint?.project_name || 'Project'}\nReturn JSON: { "files": [ { "fileName": "...", "content": "..." } ] }`,
                uiDesign: this.uiDesign || null,
                backendDesign: this.backendDesign || null
            });

            const parsed = this.parseAgentResponse(response, `auto-heal for ${fileName}`);
            const candidates = this._validateFiles(parsed.files, `auto-heal for ${fileName}`);
            if (candidates.length === 0) {
                failed.push({ fileName, error: parsed.parseError || 'model returned no file content' });
                this.writeStats.attempted++;
                this.writeStats.failed.push({ fileName, error: parsed.parseError || 'model returned no file content' });
                continue;
            }

            // Force the missing path so the broken reference is resolved, even when the
            // model answers with a different (but equivalent) file name.
            const match = candidates.find(c => this._normalizeRelPath(c.fileName) === this._normalizeRelPath(fileName));
            const chosen = { ...(match || candidates[0]), fileName };

            this.writeStats.attempted++;
            const outcome = await this.saveFile(chosen);
            if (outcome.ok) {
                this.writeStats.succeeded++;
                created.push(fileName);
                codeFiles.push({ fileName: chosen.fileName, content: chosen.content, path: outcome.path });
            } else {
                failed.push({ fileName, error: outcome.error });
                this.writeStats.failed.push({ fileName, error: outcome.error });
            }
        } catch (e) {
            failed.push({ fileName, error: e.message });
            this.writeStats.attempted++;
            this.writeStats.failed.push({ fileName, error: e.message });
            this.log(`${this.colors.red}❌ Auto-heal failed for ${fileName}: ${e.message}${this.colors.reset}`);
        }
    }

    this.log(`${created.length > 0 ? this.colors.green : this.colors.yellow}🩹 Auto-heal result: ${created.length} created${failed.length > 0 ? `, ${failed.length} failed (${failed.map(f => `${f.fileName}: ${f.error}`).join('; ')})` : ''}.${this.colors.reset}`);
    return { created, failed };
  }

  /** Normalise a model/file path to a POSIX relative path (no leading ./, no leading /). */
  _normalizeRelPath(value) {
    const raw = String(value ?? '').replace(/\\/g, '/').trim();
    if (!raw) return '';
    let normalized = path.posix.normalize(raw).replace(/^\/+/, '').replace(/^\.\//, '');
    if (normalized === '.') return '';
    return normalized;
  }

  async _runSandboxTest() {
    const stack = this._coerceStringList(this.currentBlueprint?.tech_stack);
    const testCmd = stack.some(s => s.toLowerCase().includes('node')) ? 'npm test' : 'ls -R';
    let logs = "";
    try {
        const [cmd, ...args] = testCmd.split(' ');
        this.thinking('qa', `running ${testCmd}`);
        const run = await this.sandbox.executeCommand(cmd, args, this.projectPath);
        logs = `STDOUT:\n${run.stdout}\n\nSTDERR:\n${run.stderr}`;
    } catch (e) {
        logs = `Execution Error: ${e.message}`;
    }
    return { logs };
  }

  getBlueprint() {
    return this.currentBlueprint;
  }

  getHistory() {
    return this.history;
  }

  log(message) {
    console.error(`[SWARM] ${message}`);
  }
}

