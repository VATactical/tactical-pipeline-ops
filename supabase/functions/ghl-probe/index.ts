// Temporary GHL probe, retired: answers 410 and reads nothing.
Deno.serve(() => new Response("gone", { status: 410 }));
