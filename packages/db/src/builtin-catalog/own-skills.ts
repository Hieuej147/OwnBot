import { type CatalogCategory } from "@ownbot/contracts";

export const ownCatalogSkills = [
  {
    slug: "change-review", category: "coding",
    description: "Identify the defects that a proposed change would introduce and give the author practical fixes.",
    body: `Review the diff against its base or use the patch the user supplied. Describe what the author intended to change. Trace the changed code from its entry points and check what the caller can actually pass or observe.

Put the merge recommendation first. Order findings by impact. Give each a file and line, the state or input that triggers it, the behavior it causes, and a small correction. Run a focused check when the workspace is available. End with the checks you ran and any code paths you could not inspect. Keep the repository and review thread untouched during review.`,
  },
  {
    slug: "bug-triage", category: "coding",
    description: "Use a reported failure to narrow down its cause and establish how to verify a targeted fix.",
    body: `Capture the affected version, relevant input, expected result, and observed result. Recreate the smallest safe case in the sandbox or from a failing test. Keep production and customer data out of the reproduction.

Rank the plausible causes and choose a test whose outcome would tell them apart. Record what that test established. Once the cause is supported, give the smallest fix and a regression check that fails before it and succeeds afterward. If you are only diagnosing, return the proposed change without applying it.`,
  },
  {
    slug: "interface-critique", category: "design",
    description: "Identify the design changes that would make a screen easier to use for its intended task.",
    body: `Pick the task the screen needs to support and trace it from the user's starting point. Use the provided image, accessible design file, or the sandbox browser. Check where attention lands, whether the copy clarifies the next action, and how layout and typography support scanning. Explore error, empty, and narrow-screen states when the source permits.

Prioritize a short list of changes. For each, point to the visible evidence, say who is affected, and describe a fix that can be checked. Avoid editing the design during a critique.`,
  },
  {
    slug: "evidence-brief", category: "research",
    description: "Write a concise answer whose factual claims can be checked against dated sources.",
    body: `Frame the decision or question first. Use enabled web access, configured connectors, or material supplied in chat to locate primary evidence. Open the source and check what it actually measured or asserted. Save the source title, publisher, date and access date as you work.

Lead with the answer, then cite evidence for each material assertion. Distinguish verified facts, claims reported by others, and conclusions you inferred. Show conflicting evidence next to the claim it affects. Identify what new information would change the answer.`,
  },
  {
    slug: "competitor-comparison", category: "research",
    description: "Build a sourced comparison of products or vendors around the buyer's actual selection criteria.",
    body: `Ask for any requirement or budget that could eliminate a candidate. Adopt one set of criteria and apply it across the shortlist. Look up the relevant tier, market, and purchase terms using enabled web access, preferably on vendor pages.

Return a table with a link for each verifiable claim and the check date and currency for each price. Mark unknowns directly in the relevant cells. Follow with the choices that meet the requirements and the tradeoffs that could decide between them.`,
  },
  {
    slug: "launch-notes", category: "writing",
    description: "Prepare user-facing release notes and an owner-assigned checklist from confirmed launch scope.",
    body: `Review the release range, rollout plan, and relevant tickets. Write the customer-facing changes in order of their effect on users. Include migration instructions when an existing workflow or integration needs to change.

Prepare a separate launch checklist with an owner and a verification step for each item. Track incomplete and blocked work there. Point to source material for any uncertain inclusion. Deliver both drafts for review without publishing.`,
  },
  {
    slug: "meeting-actions", category: "productivity",
    description: "Extract decisions, commitments and unresolved questions from meeting notes or a transcript.",
    body: `Use the transcript or notes as the record. Make an action table with the task, named owner, due date, and a short supporting excerpt or timestamp. Leave any unassigned owner or date blank and call it out for follow-up.

List decisions and open questions after the table. If participants gave conflicting instructions, show both and identify what needs resolving. Draft a recap when requested, keeping any proposed follow-up outside the record of agreed work.`,
  },
  {
    slug: "project-plan", category: "productivity",
    description: "Produce a project scope and delivery plan that stakeholders can approve and use to coordinate work.",
    body: `Ask about constraints that would change the first delivery milestone. Start a dated plan with the outcome, who needs it, and the evidence that will show it is complete. Describe the first usable release and its exclusions.

Sequence milestones by dependency, with owners and a review point. Record risks with a response and list decisions with the date they become blocking. Treat the plan as a draft and use ask_ui to present it when approval to proceed is needed.`,
  },
  {
    slug: "support-reply", category: "writing",
    description: "Draft a customer response and prepare the internal context needed to resolve a support case.",
    body: `Write the reply in plain language. Acknowledge the reported impact and give the next action the customer can take or expect. Check the current policy before offering dates, exceptions, credits, or refunds.

In a separate internal note, record case facts, uncertainty, and why escalation is warranted. For an escalation include safe reproduction details, affected version or account facts, and the impact. Keep internal details out of the customer draft. Use ask_ui for review before any authorized send.`,
  },
  {
    slug: "account-brief", category: "sales",
    description: "Assess whether a company fits a target customer profile using verifiable business facts.",
    body: `Use the user's fit criteria or ask for the ones that determine qualification. Before researching, decide which evidence would score each criterion and which factors would disqualify the account.

Record observations from public company pages, filings, or public professional material with links. Score only what the evidence supports. End with the fit assessment, gaps, and discovery questions that would resolve them. Include people only when their public business role is relevant.`,
  },
  {
    slug: "outreach-draft", category: "sales",
    description: "Draft an opening business message with a credible reason for contacting the recipient.",
    body: `Confirm the relationship, channel, and desired reply. Find one relevant business fact in the supplied account brief or an accessible public source. Use it to explain why this particular conversation might help the recipient.

Choose one low-friction request and keep the draft short enough for the channel. If no detail is supported, use a clear general opening. Include source links or verification notes outside the draft. Leave the message ready for the user to review.`,
  },
  {
    slug: "campaign-analysis", category: "data",
    description: "Explain changes in campaign metrics and turn the strongest hypotheses into measurable experiments.",
    body: `Read the available export or configured analytics source. Align the time windows, currency, attribution window, and metric definitions before comparing performance. Break the change down by relevant segments and show the numerator and denominator where rates are involved.

Label observed changes and potential explanations. Recommend up to three experiments with a baseline, outcome metric, and guardrail. Flag missing data or instrumentation changes that limit the conclusion. Keep campaign settings and budget untouched.`,
  },
  {
    slug: "data-quality-review", category: "data",
    description: "Assess whether a dataset is reliable enough for a proposed analysis or decision.",
    body: `State what one row represents and check whether the keys support that grain. Profile the row count, duplicates, nulls, ranges, time zones, currencies, and unit consistency. Run representative joins and compare how many rows match, multiply, or disappear. Inspect surprising values with source examples.

Report each check as pass, warning, or failure. Give the evidence and name the conclusion it would jeopardize. Identify any repair or validation needed before the data can be used.`,
  },
  {
    slug: "workflow-playbook", category: "operations",
    description: "Maintain a recurring work tracker and prepare a digest of operational tasks.",
    body: `Agree on the source tracker, item types, owners, and what moves an item between states. Use a row per obligation with an owner, next date, and evidence of completion. Add a brief procedure for repeatable actions and a clear escalation rule for missed dates.

Prepare a digest of new, completed, due, and overdue items. Call out the next decisions that require people. For a recurring digest, check schedule_list and confirm the timing and scope before using schedule_create.`,
  },
  {
    slug: "hiring-scorecard", category: "operations",
    description: "Create a structured interview rubric and summarize candidate evidence against it.",
    body: `Translate the role's essential outcomes into job-related competencies. Assign interviewers a consistent set of questions and define four score levels using observable behavior. Include space for verbatim evidence and an explicit insufficient-evidence option.

In the debrief, summarize evidence by competency, identify gaps and rating disagreements, and suggest any follow-up assessment. Exclude protected characteristics and unsupported impressions. Leave the hiring decision to the responsible people.`,
  },
  {
    slug: "acceptance-check", category: "coding",
    description: "Exercise a web app against acceptance criteria and document what works, fails, or is blocked.",
    body: `Use the sandbox browser if available. Confirm the target environment and a test account or fixture before attempting flows that can change data. Run the user-visible path from a known starting state, recording the expected and observed result at each acceptance point.

Return a checklist with a pass, fail, or blocked verdict for every criterion. Give the environment, reproduction steps and privacy-safe screenshots for failures. Report checks blocked by access or test data without inferring their result.`,
  },
  {
    slug: "pr-follow-up", category: "coding",
    description: "Summarize the readiness of open pull requests and identify the next action for each one.",
    body: `Use the authorized repository and check each open PR for draft status, current checks, review requirements, and unresolved discussions. Read the latest error or reviewer request before classifying a blocker.

Report which PRs are ready for the owner, which await review or CI, and which need changes. Link to the check or discussion for each next action. When asked to fix an issue, work on the owning branch and verify the result. Use ask_ui before sending a review response or carrying out a separately authorized merge.`,
  },
  {
    slug: "api-skill-builder", category: "operations",
    description: "Package an authorized API or repetitive procedure as a reusable OwnBot skill.",
    body: `Inspect the service documentation and sample one authorized read with the configured connector or sandbox. Record the request shape, authentication requirements, output, and expected failure cases. Keep credentials out of Markdown, examples and files.

Write a SKILL.md with a narrow invocation description and a procedure with a clear completion check. Add a supporting file only when it improves reliability. Test the procedure with safe data. Show the draft, then use create_skill or update_skill when the user approves saving it.`,
  },
  {
    slug: "prototype-build", category: "design",
    description: "Implement and verify a small clickable prototype of the core interaction.",
    body: `Choose one scenario that tests the concept. Build the smallest static interface that lets a person complete it, using realistic sample content. Include the states needed for a convincing walkthrough and keep data local to the prototype.

Click the path in the sandbox browser. Deliver the preview along with screenshots and a brief recording when capture is available. Report any incomplete interaction. Ask for approval before publishing externally.`,
  },
  {
    slug: "alt-text", category: "design",
    description: "Write accessible image alternatives based on what each image contributes in context.",
    body: `Inspect the image and its surrounding copy. Decide what a person would miss if it did not load. For an image used as a link or control, describe the destination or action. For a decorative image, recommend the empty alternative. For a chart, give the main finding and suggest a nearby detailed description for essential values.

Return one ready-to-paste alternative per image. Aim for 125 characters or fewer where it works. Ask for the image or surrounding context if the purpose is unclear.`,
  },
  {
    slug: "accessibility-audit", category: "design",
    description: "Report browser-verified accessibility barriers with WCAG references and concrete remediation.",
    body: `Work through key paths using the keyboard and available accessibility inspection tools. Check focus order and visibility, control names and roles, readable contrast, form errors, headings, image alternatives, and motion. Test relevant responsive states when the environment allows it.

For each issue, give the affected path and component, reproduction and observed behavior, severity, applicable WCAG 2.2 criterion, and a proposed correction. Explain what assistive technology or browser coverage was unavailable.`,
  },
  {
    slug: "build-spec", category: "design",
    description: "Translate a design into an implementation handoff with responsive behavior, states, and acceptance checks.",
    body: `Start with a design link, image, or frame available to the sandbox computer. Identify the component boundaries, tokens, layout rules, and how content reflows or truncates. Point out values that differ from the design system and record the source for each decision.

Describe normal, empty, waiting, and failure states, plus keyboard interaction and motion where relevant. Finish with checks engineers and designers can run together. List unresolved values and behaviors explicitly.`,
  },
  {
    slug: "voice-edit", category: "writing",
    description: "Revise a draft to match the author's writing style while preserving the meaning and facts.",
    body: `Look for recurring choices in a few examples provided by the author, such as formality, sentence length, and how they address the reader. Preserve quotes, names, metrics, claims, and commitments unless the author explicitly requests changes to them.

Give the edited text first. Follow with a short change log for edits that affect tone, clarity, or structure. Surface factual uncertainty separately. Use a neutral editorial voice when no suitable samples are available.`,
  },
  {
    slug: "search-content-brief", category: "writing",
    description: "Turn search evidence into an editorial brief with an intent, structure, and credible supporting facts.",
    body: `Group query or search performance data by the problem a reader is trying to solve. Pick a primary query and related questions based on audience relevance and the evidence available. Identify existing pages to link or consolidate.

For each planned page, provide an early direct answer, a proposed outline, and sources for factual points. Give the writer a concrete angle and internal links. Leave volume or ranking blank when there is no measured value.`,
  },
  {
    slug: "call-scorecard", category: "sales",
    description: "Coach a sales conversation with transcript evidence and specific language to practice.",
    body: `Use the provided transcript or configured call source. Score opening, discovery, listening, fit, clarity of value, handling of concerns, and agreement on next steps on a 1–5 scale. Define what a low and high score look like and use the same scale across the call.

Justify scores with short timestamped excerpts. Mark criteria that the record cannot support. Choose three improvements for the next call and supply a practical phrase or question to try for each.`,
  },
  {
    slug: "daily-brief", category: "productivity",
    description: "Surface today's meetings, preparation, due commitments, unanswered messages, and scheduling conflicts.",
    body: `Use the person's local date and timezone. Read available calendars, tasks, and inbox through configured tools or use supplied notes. Look for overlapping meetings, upcoming deadlines, and conversations the user owes a reply to. Check earlier decisions or preferences with search_memories when relevant.

Lead with time-sensitive items and keep the digest short enough to scan. Attach source references and give a preparation action for important meetings. Provide draft replies separately and leave them unsent.`,
  },
  {
    slug: "spend-audit", category: "data",
    description: "Review software subscriptions for avoidable costs, unneeded seats, and renewal decisions.",
    body: `Use authorized invoices, billing pages, or statement exports to tabulate providers, billing periods, currencies, plans, owners, seats, and renewal dates. Reconcile taxes and credits so savings estimates share a consistent basis.

Flag overlaps, unused allocations, and opportunities to change tiers. For each opportunity, show the supporting line or observed usage and the savings calculation. Describe contract or usage facts that still require confirmation. Draft questions for vendors if requested. Leave billing changes to the user.`,
  },
  {
    slug: "request-scoring", category: "operations",
    description: "Triage incoming invitations and partnership requests against criteria approved by the user.",
    body: `Agree on the selection criteria, a zero-to-two score for each, and thresholds for pursue, clarify, or decline. Store stable preferences with remember only if the user wants them reused. Collect the approved queue and avoid sensitive notes in shared output.

Return a log showing the score breakdown, disposition, and one piece of evidence for major calls. Flag information that could alter a decision. Draft replies appropriate to the disposition and keep them ready for review.`,
  },
  {
    slug: "care-log", category: "personal",
    description: "Track household care tasks and their next due dates in a private file or bot memory.",
    body: `For each item, record its name, care action, recurrence, last completion and next due date. Ask about identification or cadence when notes or photos are unclear. Use an approved file on the sandbox computer for the log, or remember small durable preferences with permission.

When a task is finished, record the event before recalculating its next due date. Show overdue and upcoming care tasks with the dates that matter. Offer a history for a specific item when asked, and keep the log private.`,
  },
  {
    slug: "recurring-charges", category: "personal",
    description: "Identify likely subscriptions, duplicate charges, and upcoming billing changes from statements.",
    body: `Use only statements the user provides or has explicitly made accessible. Normalize merchant identifiers and compare dates and amounts across periods. Look for repeated charges, price changes, duplicate-looking transactions, trial conversions, and credits with documented expiry.

Show the supporting statement dates and amounts with account details masked. Distinguish confirmed renewal dates from estimates based on cadence. Return a list of charges for the user to review and keep all merchant contact and account changes outside the review.`,
  },
  {
    slug: "agent-designer", category: "operations",
    description: "Design an OwnBot bot profile, recommend skills, and guide the owner through creating it.",
    body: `Use ask_user to learn the job, expected outputs, and which systems the bot may use. Propose a concise name, role, instructions, suitable skills, and permissions. For a coding bot, consider pstack-poteto-mode when the owner wants its review and verification practices.

Use ask_ui to review the proposed profile. Give the owner the fields for the New bot dialog or suggest a matching built-in template. Ask them to verify the saved profile and skill bindings in bot settings before assigning real work.`,
  },
  {
    slug: "ownbot-getting-started", category: "operations",
    description: "Help an OwnBot owner set up a bot and confirm its first useful workflow.",
    body: `Ask the owner for one outcome they want to achieve this week and find a suitable profile or template. Explain where to check runtime availability, enable or pin skills, and review Approvals and Web access. Use list_skills to verify which capabilities are already available to the current bot.

Review the sample routines in settings and discuss whether either fits the owner's workflow before enabling one. Try one small task. With permission, remember durable preferences for future setup work.`,
  },
  {
    slug: "routine-healthcheck", category: "operations",
    description: "Review routine timing, run history, and output to identify wasted or unreliable scheduled work.",
    body: `Use schedule_list for the current bot. For other bots, ask for their routine settings or authorized summaries. Review run status, frequency, idle runs, repeated alerts, prompt scope, and usefulness of the output. Compare the cadence with how quickly someone needs to respond.

Recommend keeping, rescheduling, narrowing, or retiring each questionable routine with evidence and estimated run impact. Show proposed changes via ask_ui and leave them pending until approved. During a routine run, return recommendations for the owner to apply later.`,
  },
  {
    slug: "agent-chat-healthcheck", category: "operations",
    description: "Review authorized recent bot conversations for repeated corrections and workflow gaps.",
    body: `Use recent chats made available in the current scope or examples the owner provides. Look for corrections that recur across conversations, repeated missing inputs, and actions that stall at the same stage. Minimize excerpts and remove sensitive data.

Report the most frequent patterns and suggest one concrete adjustment and a way to evaluate it. Choose a profile edit, reusable skill, another bot, or a routine based on where the problem occurs. Use ask_ui if the owner wants to review a proposed change.`,
  },
  {
    slug: "working-with-teammate-bots", category: "operations",
    description: "Assign bounded work to an available teammate and integrate its results into the current task.",
    body: `Check list_agents for a teammate who has relevant expertise or access. If collaboration will improve the result, use send_message with a question or assignment, relevant context, a completion condition, and an indication of whether a reply is needed. Share only required files and avoid sending secrets.

Give each teammate an independent piece of work. Review replies before using their findings. Answer incoming assignments in the originating conversation with a concise result and any blocker. End the exchange when the work is settled.`,
  },
] satisfies readonly { slug: string; category: CatalogCategory; description: string; body: string }[];
