## output-truncated
The response exceeded the output limit; keep the answer and optional QA concise.

## output-not-stopped
Finish the entire response normally.

## output-empty
A response is required, including when abstaining.

## output-fence
Use a single JSON object, optionally inside one code fence, with no prose outside it.

## output-json
Return valid JSON, with no trailing commas or extra values.

## output-not-object
Return a single JSON object, not an array or scalar.

## coverage-not-array
coverage must be an array.

## coverage-row-count
Provide exactly one coverage row per supplied question.

## coverage-question-id
Each coverage row must use a supplied question ID.

## coverage-duplicate-question
Do not repeat a question ID in coverage.

## coverage-status
Each row status must be supported, missing, or conflict.

## citation-not-array
Each row must provide a citationIds array.

## citation-outside-candidates
Only cite IDs allowed for that specific question.

## citation-conflict-count
A conflict needs at least two distinct candidate IDs that actually disagree.

## citation-supported-empty
A supported row needs at least one directly supporting candidate ID.

## citation-missing-nonempty
Missing rows must have an empty citationIds array.

## citation-unknown-source
Only cite IDs with excerpts supplied in this request.

## reply-not-string
reply must be a string (empty when abstaining).

## needs-human-not-boolean
needsHuman must be a JSON boolean.

## complete-not-boolean
complete must be a JSON boolean.

## reply-empty
Provide a nonempty reply if the whole request is supported; otherwise abstain.

## reply-local-path
Do not include local file paths in the reply.

## reply-too-long
Keep the reply to at most 700 characters.

## document-kind
For a supported answer, classify document.kind as existing or synthesis.

## existing-no-common-source
The cited excerpts did not include one original document supporting every question. Use existing only if you can cite direct support for every question from the same documentGroup. Otherwise use synthesis with a standalone question and answer only if the cited excerpts together fully support the request.

## synthesis-question
Provide a nonempty standalone document.question for synthesis.

## synthesis-answer
Provide a nonempty self-contained document.answer for synthesis.

## synthesis-local-path
Do not include local file paths in the synthesized question or answer.

## fallback
Review every output requirement and provide only claims directly supported by the supplied evidence; otherwise abstain.