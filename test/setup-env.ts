// Tests opt into their own credentials. Clear the developer's keys before any fixture runs.
for (const key of ["EXA_API_KEY", "TAVILY_API_KEY", "BRAVE_API_KEY", "PARALLEL_API_KEY", "DIFFBOT_API_TOKEN", "BRIGHTDATA_API_KEY", "BRIGHTDATA_SERP_ZONE", "PI_GRASP_GITHUB_PUBLIC_TOKEN", "PI_GRASP_USAGE_LOG"]) delete process.env[key];
