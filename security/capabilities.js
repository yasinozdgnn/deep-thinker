/**
 * What the security tools actually do.
 * Published so the tool never overstates itself (the previous version claimed
 * "OWASP Top 10 scan" while returning a hardcoded string).
 */
export const CAPABILITIES = `🔎 **Security tool capabilities (honest scope)**

**What these tools are**
Static pattern analysis over files that are actually read. Every finding names a
file, a line and a CWE. Severities are heuristic.

**What they can find**
• Hardcoded credentials (AWS, GitHub, Slack, Stripe, private keys, JWTs, high-entropy strings)
• Command injection shapes (exec with template literals, shell:true, subprocess shell=True)
• SQL built by string concatenation
• Dynamic code execution (eval, new Function, Python eval/exec)
• TLS verification disabled, CORS wildcard, weak hashes, Math.random for secrets
• XSS surfaces (innerHTML, dangerouslySetInnerHTML)
• Path traversal shapes (path.join with request data), open redirects
• Timer/listener imbalance as a memory-leak hint
• Real dependency advisories via \`npm audit\` (needs a lockfile)
• Real HTTP timings and real on-disk bundle sizes

**What they CANNOT do**
• Prove absence of vulnerabilities. A clean run means "no pattern matched", nothing more.
• Detect logic flaws, authorization mistakes or business-rule bugs
• Do taint analysis / data-flow tracking
• Replace a runtime penetration test, SAST engine or dependency scanner
• Fetch remote URLs (an OpenAPI URL must be downloaded first)

Treated as advisory input for a human review, never as a sign-off.`;
