// The server's name: its command and its config folder.

import pkg from "../package.json" with { type: "json" };

export const NAME = pkg.name;
