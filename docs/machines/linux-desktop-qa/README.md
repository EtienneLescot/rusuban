# Vivo desktop QA

This launcher is for the Vivo's dedicated `rusuban` account and the OpenScreen lease. It allocates a private authenticated Xvfb display and supervises it for the life of the lease. The existing pinned Linux MCP driver handles screenshots and normal input. `drag` uses the pinned X11 `xdotool` on the same display, including button release when motion fails or the launcher is stopped. It requires the XTEST extension provided by Xvfb.

Deploy `desktop-session.py` and `x11_drag.py` together to `~/rusuban/desktop-qa` as the dedicated account after the desktop lease has ended. The existing `start-mcp.sh` and `with-desktop-env.sh` continue to call `desktop-session.py mcp RUN` and `desktop-session.py app RUN COMMAND`. The existing pinned Xvfb, xdotool and Linux MCP binary paths are listed in `desktop-session.py`.

Run the local checks with `python3 -B -m unittest discover -s docs/machines/linux-desktop-qa -v`. From a normal leased worker, validate the route by clicking an isolated fixture, dragging a known item and checking the resulting screenshot and mouse-up event.
