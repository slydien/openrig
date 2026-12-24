# Rex is the default terminal backend, chosen per daemon

The person wants to use OpenRig from the Rex app on their iPhone, so seats run directly in Rex by default. herdr-core stays available through the `terminal.backend` setting, because that integration works and should not be lost. Until the person has tested their teams from the iPhone app, Rex is opt-in and herdr-core stays the default.

## Considered Options

- **Rex as a viewer over tmux** (`rig terminal open --provider rex`, already in upstream): rejected, because it nests tmux inside Rex.
- **Choosing the backend per rig:** put off. The daemon talks to one backend today, and driving two at once is much more work.

## Consequences

- Switching backends means stopping every rig, the kernel included, and starting them again.
- OpenRig alone restarts its seats. After a Rex server restart, Rex's own session restore relaunches Claude Code when Rex's Claude hook is installed, which would leave an agent running that OpenRig didn't start. Seats therefore run without `OSC7577_TOKEN`, which a program needs to ask Rex for that; the person's own Rex sessions keep it.
- Rex saves a terminal's `env` option in plain text in its state folder. A seat's environment holds tokens, so it reaches the seat's shell through a one-use named pipe instead.
- In Rex, closing a tab ends the program in it. OpenRig marks that seat as closed and does not relaunch it.
- Rex keeps a closed tab for a while so the close can be undone, and its program runs on, out of reach of Rex's own calls. OpenRig therefore saves each seat's shell (process id and start time) and ends that process itself before it starts the seat again.
- Rex can't start a new program in a terminal it already has, and OpenRig's handover and runtime switch expect a terminal's id to stay the same. OpenRig gives each seat an id of its own and changes the Rex terminal behind it.
