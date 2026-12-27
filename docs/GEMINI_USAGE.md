# How we used Gemini

Gemini does two distinct jobs here, on two different models, and the first one is the reason this product exists.

| Role | Model | Job |
| --- | --- | --- |
| Vision | `gemini-3.1-flash-image` | Reads the real Street View frame, returns it annotated with hazard zones and a legend. Also renders the proposed-fix visualization. |
| Text | `gemini-3.7-flash` | Turns collisions, 311 counts, press headlines, resident quotes, and the audit findings into a letter to the correct District Supervisor, citing each source. |

**Vision: the corner seen three ways.** Not a before and after pair. A three state narrative, observation to diagnosis to prescription:

1. **Today.** The real Street View frame for the corner, fetched server side after the free metadata endpoint confirms coverage. Google attribution stays visible in the image.
2. **Hazards.** The Today frame goes to `gemini-3.1-flash-image`, which reads the actual photograph and returns it annotated: red hatching over sub-standard or faded crosswalk markings, amber over vehicle turning conflict zones, plus a legend naming the intersection. The distinction that matters is that this is an **audit of a real photograph**, not an invented scene: the model is finding the hazards in a specific corner that exists, and the annotation is rendered onto that frame. The image prompt specifies the two kinds of markings. The separate structured assessment below determines which conditions the model flagged. A reviewer should use that assessment for attribution.
3. **Proposed fix.** The same Today frame, edited to hold everything constant (buildings, vehicles, people, sky, poles, signals, camera angle, lighting) while changing only the safety infrastructure: fresh asphalt, high visibility continental crosswalks, a green painted bike lane with white flex posts, and a concrete curb extension with plantings. Labeled on the page as an AI visualization of a proposed fix, never as a photograph of something that exists.

Both derived states are generated in parallel, on demand, the first time a corner is opened, and stored in Cloudflare KV keyed by corner and state. A page never blocks on generation: the imagery lane returns `pending` immediately and the panel polls until the frames land, usually within ten seconds. Nothing regenerates for a corner that already has frames, which is what keeps a public, billed image model from being an open tap.

The pipeline is not tuned to one corner. It was validated first on a completely different intersection, Telegraph Avenue and Durant Avenue in Berkeley, producing the same three states from the same code path. Any intersection with Street View coverage works, typed into the search box, with no code change.

**Text: the ask.** `gemini-3.7-flash` receives the corner, the district, the Supervisor's name, the live collision and 311 counts, the top two Exa headlines with outlets, one resident quote, the hazards the visual audit named, and the costed fix with its grant program. It returns a letter under 220 words in plain civic English.

## Reading the visual audit

Read `/api/hazards` for the individual corner. The AUDITED tier describes imagery availability. A separate model call assesses one photograph for four conditions. Both the Worker and the batch importer require all four `present` fields to be Boolean. A missing field or a string such as `"false"` invalidates the visual response. The Worker can still show city reports with `audited: false`. A valid `false` can mean the model was unsure or the view was obstructed.

| Label | What a reviewer can check |
| --- | --- |
| CONFIRMED | A visual flag plus at least three related 311 reports in 12 months or, for the two crossing hazards, at least one pedestrian crossing collision in five years. |
| CANDIDATE | A visual flag without enough support from the available counts. The model may be wrong. |
| REPORTED | At least three related 311 reports without a visual flag. This includes cases where no usable visual response arrived. |

The [query definitions](../src/hazards.js) use an 80-meter radius. A nearby collision might relate to another approach. It cannot establish the cause of a crash or verify the condition of the paint. The draft instructions keep observations separate from counts. The numeric verifier does not establish causality or check every interpretation in the prose.

New results list failed or malformed queries in `unavailableQueries`, including when no hazard row appears. A missing applicable count is `null`. An empty list means the count queries returned usable results. A cached result without this field predates these checks. Its original model response and query completeness cannot be reconstructed from the stored labels. This change leaves those records in place.

Run `node --test tools/hazard_evidence.test.mjs` for an offline check with synthetic responses. It exercises the labelling rules and reviewer display. Measuring visual accuracy would require independent human labels for the same images.

The letter renders as a draft with a copy button. **Nothing is ever sent to any official, and no email addresses appear anywhere in this product.**
