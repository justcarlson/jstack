# Verification surfaces

Drive the real path with the rig's tools first. Open each capture, check its
content and attach it with `jstack gate proof attach FILE --surface NAME --level L3`.
Never send evidence externally without permission.

- **web** — click, type and submit in a browser. Verify text, URL, console and
  persisted state. Inspect phone and desktop widths. Capture motion for timing.
- **auth** — prefer a test account. Real accounts require consent. Use runtime
  secret delivery, never argv, logs or briefs. Use authorized passkeys or TOTP.
  Stop for a human challenge. Crop codes and account details from the result.
- **native_gui** — drive accessibility first, pixels for missing controls.
  Reread fresh state. Capture the window alone, removing notifications and clocks.
- **vnc** — use view-only when possible. Capture the viewer or framebuffer only.
  For auth, desktop and VNC redact first, then pass `--redacted`. Public or
  unknown repositories require it.
- **video** — check duration, streams and size with ffprobe. Inspect start,
  action and end on a contact sheet (`ffmpeg -i clip.mp4 -vf "fps=1,scale=320:-1,tile=4x3" sheet.png`).
  Attach sheet and clip.
- **audio** — feed known input, verify the response, capture output from the sink,
  transcribe and compare with expected text. Report exact, near or off. Mismatch
  fails. Attach audio and transcript.
- **ssh / vm** — identify by role only. Run on the remote side. Check output
  and exit. Install on a clean snapshot, keep logs and revert or destroy the VM.
  Never change keys, known hosts or firewall to gain access. Stop on denial.

For a physical step only (touch, biometric, cable, presence), use
`block --class physical --human-only`. Log each available lane with
`--tried TOOL=EVIDENCE` or two distinct attempts when none configured.
This exhaustion rule never applies to access or approval gates.

## Stateful systems

Model first. Seed clock, scheduler, RNG and faults. Fake only the network edge.
Compare generated command sequences against a simple reference after every
step. Shrink failures, retain the replay token, reproduce red then green,
and pair each model flip with a planted fault on the real code.

## Paired performance

Build both heads. Match load, host, seeds and inputs. Discard warmup and
interleave paired fresh launches (ABBA or BAAB). Keep raw pairs, p95, peak RSS
and bytes. Require a paired verdict (signed-rank or planned sequential test)
and confidence interval. No speedup claim if the interval spans zero.

## Local traces

After two failed log guesses, state a falsifiable hypothesis. Collect local
OTLP only, instrument with temporary `debug.` spans and run the real path.
Compare traces, revise, isolate the cause and rerun after fixing. Stop the
collector and verify all temporary markers are gone before commit.
