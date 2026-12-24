# OpenRig

A control plane for persistent teams of coding agents. These are the terms for where agents run and where a person sees them.

## Language

**Seat**:
A durable position in a rig, with an address and a role. The agent sitting in it can change without the seat changing.
_Avoid_: Agent (when the position is meant), pane

**Terminal backend**:
The program that runs the seats' terminals: Rex, herdr-core or tmux. One daemon uses exactly one.
_Avoid_: Multiplexer, provider

**Viewer**:
Something a person uses to look at seats, such as the Rex app or Herdr. Closing a viewer never stops a seat.
_Avoid_: Client, terminal backend

**Rig session**:
The one Rex session that holds a rig's seats, one tab per seat.
_Avoid_: Workspace, space

**Closed seat**:
A seat whose terminal a person ended, for example by closing its tab. It stays stopped, needing attention, until someone asks for it back.
_Avoid_: Crashed seat, detached seat
