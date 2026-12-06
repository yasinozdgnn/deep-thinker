import { callAI, callAIWithThinking, extractCodeFromResponse, writeFileContent } from '../helpers/index.js';
import { buildToolDetectionPrompt, CODE_QUALITY_REQUIREMENTS, PREMIUM_UI_GUIDELINES } from '../prompts/index.js';
import { getFrameworkRules } from '../prompts/frameworks.js';

// AI-powered tool detection
async function autoDetectTool(prompt) {
  const toolPrompt = buildToolDetectionPrompt(prompt);
  const response = await callAI(toolPrompt);

  try {
    const jsonMatch = response.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const result = JSON.parse(jsonMatch[0]);
      if (result.tool && typeof result.confidence === "number") {
        return result;
      }
    }
  } catch (error) {
    console.error("Failed to parse auto-detect response:", error.message);
  }

  return {
    tool: null,
    confidence: 0,
    reasoning: "Could not determine appropriate tool",
  };
}

export const coreHandlers = {
  auto_detect: async (args = {}) => {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
      return { content: [{ type: "text", text: "❌ auto_detect requires a non-empty `prompt`." }], isError: true };
    }

    let result;
    try {
      result = await autoDetectTool(args.prompt);
    } catch (error) {
      return {
        content: [{ type: "text", text: `❌ Tool detection failed: ${error.message}` }],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text:
            `🎯 AI Tool Selection\n\n` +
            `Selected Tool: **${result.tool}**\n` +
            `Confidence: **${Math.round(result.confidence * 100)}%**\n` +
            `Reasoning: ${result.reasoning}\n\n` +
            (result.tool
              ? `➡️ Nothing was executed automatically. Call \`${result.tool}\` explicitly to run it.\n\n`
              : `➡️ No tool was selected, so nothing was executed.\n\n`) +
            `[If you want to use a different tool, specify it explicitly, e.g.:]\n` +
            `@DeepThink analyze_query SELECT * FROM users\n` +
            `@DeepThink security_scan ./src/auth.js\n` +
            `@DeepThink generate_dockerfile --framework react\n\n` +
            `[View all tools: https://github.com/YOUR_REPO/tree/main/README.md#tools]`,
        },
      ],
    };
  },

  deep_think_chat: async (args = {}) => {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
      return { content: [{ type: "text", text: "❌ deep_think_chat requires a non-empty `prompt`." }], isError: true };
    }

    let content;
    try {
      content = await callAI(args.prompt);
    } catch (error) {
      return { content: [{ type: "text", text: `❌ Model call failed: ${error.message}` }], isError: true };
    }

    const projectPath = args.projectPath || process.cwd();
    const code = extractCodeFromResponse(content);

    // extractCodeFromResponse returns null when there is no fenced block (it used to hand
    // back the whole prose answer, which then overwrote real files with chatter).
    if (code !== null && code.trim() !== '') {
      const extMatch = args.prompt.match(/\.(\w+)\s/); // .html, .js, .py gibi
      const langMatch = content.match(/```(\w+)/);
      const ext = extMatch ? extMatch[1] : (langMatch ? langMatch[1] : 'txt');
      const fileName = `output-${Date.now()}.${ext}`;
      const filePath = `${projectPath}/${fileName}`;

      try {
        await writeFileContent(filePath, code, { root: projectPath });
        return {
          content: [{ type: "text", text: `[Deep Thinking]\n\n📄 **Dosya kaydedildi:** \`${fileName}\`\n\n${content}` }],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `[Deep Thinking]\n\n⚠️ Kod üretildi ama kaydedilemedi (${error.message})\n\n${content}` }],
          isError: true,
        };
      }
    }

    return {
      content: [{ type: "text", text: `[Deep Thinking]\n\n${content}` }],
    };
  },

  deep_think_verbose: async (args = {}) => {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
      return { content: [{ type: "text", text: "❌ deep_think_verbose requires a non-empty `prompt`." }], isError: true };
    }

    let result;
    try {
      result = await callAIWithThinking(args.prompt);
    } catch (error) {
      return { content: [{ type: "text", text: `❌ Model call failed: ${error.message}` }], isError: true };
    }

    return {
      content: [
        {
          type: "text",
          text: `[Deep Thinking - Verbose Mode]\n\n${result.formatted}`,
        },
      ],
    };
  },

  deep_think_code: async (args = {}) => {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
      return { content: [{ type: "text", text: "❌ deep_think_code requires a non-empty `prompt`." }], isError: true };
    }

    // CoderAgent'in kalite prompt'larını kullan — tıpkı swarm'daki gibi
    const stackRules = args.stack ? getFrameworkRules(
      Array.isArray(args.stack) ? args.stack : args.stack.split(',').map(s => s.trim())
    ) : '';
    
    const coderPrompt = `Persona: Principal Software Engineer
Goal: Implement the requested code with Zero-Bug/Production-Grade quality.

${CODE_QUALITY_REQUIREMENTS}

${PREMIUM_UI_GUIDELINES}

${stackRules}

Task: ${args.prompt}

OUTPUT FORMAT:
Return ONLY the code inside a markdown code block with the appropriate language tag.

\`\`\`language
// your code here
\`\`\``;

    let glmResponse;
    try {
      glmResponse = await callAI(coderPrompt);
    } catch (error) {
      return { content: [{ type: "text", text: `❌ Code generation failed: ${error.message}` }], isError: true };
    }

    const code = extractCodeFromResponse(glmResponse);
    if (code === null || code.trim() === '') {
      return {
        content: [{ type: "text", text: `[Deep Thinking - Coder Enhanced]\n\n⚠️ The model returned no fenced code block, so NO file was written.\n\n${glmResponse}` }],
        isError: true,
      };
    }

    // FilePath yoksa otomatik oluştur
    const projectPath = args.projectPath || process.cwd();
    let filePath = args.filePath;
    if (!filePath) {
      const extMatch = args.prompt.match(/\.(\w+)\b/);
      const langMatch = glmResponse.match(/```(\w+)/);
      const ext = extMatch ? extMatch[1] : (langMatch ? langMatch[1] : 'txt');
      filePath = `${projectPath}/output-${Date.now()}.${ext}`;
    }

    try {
      await writeFileContent(filePath, code, { root: projectPath });
    } catch (error) {
      return {
        content: [{ type: "text", text: `[Deep Thinking - Coder Enhanced]\n\n⚠️ Code was generated but could not be saved: ${error.message}\n\n${glmResponse}` }],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: `[Deep Thinking - Coder Enhanced]\n\n📄 **Dosya kaydedildi:** \`${filePath}\`\n\n${glmResponse}`,
        },
      ],
    };
  }
};
