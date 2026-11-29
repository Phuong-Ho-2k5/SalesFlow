console.error("Deployment is not enabled in M1. Complete cloud preflight, provide real staging resource IDs, and implement the pipeline before M4 deployment. This command creates no cloud resources.");
process.exitCode = 2;
