---
name: mobile-hci-audit
description: Evaluate an Android or iOS app for readability, visual hierarchy, discoverability, feedback, latency and accessibility. Discover screens and transitions from the current build, inspect rendered states, and prioritize measurable improvements. Use for 모바일 앱 전수 평가, 가독성·시인성·직관성 점검, or preview-to-device parity reviews.
---

# Mobile HCI audit

Start from what a person is trying to accomplish. Discover the surfaces again for every build. Use `impeccable` for native platform conventions and its technical audit where available. This skill adds an evidence trail from task to rendered state to user outcome. Follow the workspace rules for authorization, data handling, temporary resources and verification.

## Establish the test contract

Record build identity, platform, OS, real or simulated hardware, viewport in logical units, scale, language, theme, accessibility settings, input method, data fixture and connection conditions. Identify the approved reference revision and its interactions. If only notes survive, restrict comparisons to what they describe. Record reported failures even when the lab cannot reproduce them.

Write one sentence per task with actor, context, intended result, competing signals, cost of a mistake and way back. Include frequent, interrupted, novice and high-consequence paths. Decide what counts as success before testing. Measure completion, wrong actions, retries and elapsed time separately. Only participants can report satisfaction.

## Build a coverage graph

1. Trace entry points, navigation destinations, conditional rendering, localizations, permissions, data transitions and externally triggered paths in current sources or product documentation. Independently traverse the installed build from launch and resume. Reconcile both inventories. For black-box access explicitly bound coverage to discovered paths.
2. Give each distinct task state an ID. Record `ID | entry and prerequisites | trigger | expected result | exit/recovery | variants | evidence | verdict`. Add a node whenever the available actions, visible information, geometry, focus or input owner changes. Include short-lived feedback and intermediate states. Record blocked branches and why. Deduplicate only after proving equivalent behavior and presentation.
3. Follow every outgoing action, including Back, cancellation, interruption and retry, using disposable synthetic data. Add newly discovered branches until the frontier is empty or explicitly blocked. Exercise empty, populated, dense, long and translated content, unavailable dependencies and delayed results where applicable. Record the state before and after each step, including misroutes. For consequential actions compare the visible outcome with an independent record in the isolated fixture. Test lost acknowledgement after success, repeated taps and retry. Verify the intended effect count and recovery after reopening. Without an independent observation, mark the effect unverified.
4. Cross each distinct visual role with light and dark, selected and unselected, enabled and disabled where supported. Exercise the narrowest and widest supported windows, both sides of layout breakpoints, keyboard shown and hidden, rotation or posture change mid-task, enlarged text, reduced motion and assistive input. Prioritize combinations with different backgrounds, competing gestures or irreversible effects. Report sampled combinations separately from full coverage.

## Execute and challenge

Delegate isolated device operation and capture to an execution-capable agent when requested. Assign a vision-capable reviewer the task goals, unlabeled captures and evidence IDs first. Ask which item is active, what needs action, what changed, what to do next and what might be mistaken for a control. Then reveal the expected state and ask for counterexamples. Keep final decisions with the coordinator. Model judgments are expert hypotheses, never participant results.

Capture native screenshots, accessibility trees and short time-aligned recordings for transient states. On Android scope adb to the test serial and inspect TalkBack behavior. On iOS scope simctl to the test UDID and use Accessibility Inspector and VoiceOver on supported hardware. Record original settings and restore them. An accessibility tree omits some custom drawing. Images cannot prove focus order, hit bounds or delivery of input. Use synthetic content and omit credentials, personal identifiers and private output from evidence.

Apply [the measurement guide](references/measurement.md) to each node and edge. Compare matching viewports and inputs between reference and build. Normalize points to the same usable rectangle after insets, scaling, transforms and keyboard occlusion. Check center, edges, corners, handedness, a moving finger and changes in window size. Compare the visual anchor, hit region, committed result and cancellation behavior independently.

## Decide and retest

Separate observed, measured, source-derived, reported and inferred claims. For each finding give the task impact, conditions, shortest reproduction, expected and actual result, evidence ID or file and line, plausible alternative explanation, a discriminating test, proposed change and acceptance check. Group repeated failures by the shared cause while retaining affected IDs. A high average cannot cancel an inaccessible critical task.

Prioritize by consequence, frequency, recoverability and confidence. Escalate unsafe or blocked tasks first, then repeated wrong actions or unreadable essential information, then effort and polish. Distinguish platform recommendations, adopted requirements and research hypotheses. Report discovered, exercised, blocked and untested counts with their denominators and the missing variants. Never count source inspection as a rendered visit. When changes are authorized, replay the original failure and affected neighboring paths under matched conditions, then compare the same measures. Refresh the graph from the new build before calling the audit complete.
