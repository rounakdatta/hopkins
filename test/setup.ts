// Agents' shells carry the address and password of the Paseo they run in. A test that started
// hopkins with them would reach that daemon, and the user's own hopkins conversation: never.
for (const key of ["PASEO_LISTEN", "PASEO_PASSWORD", "PASEO_HOME"]) delete process.env[key];
