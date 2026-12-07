require("dotenv").config();
const fs = require("fs");
const path = require("path");
const inquirer = require("inquirer");
const {
  getAllJiraIssues,
  getSpecificJiraIssues,
  getJiraCustomFields,
  downloadAttachment,
  listProjects,
  getIssueWatchers,
  getJiraIssueTypes,
  DEFAULT_FIELDS,
} = require("./jira-client");
const { generateMapping } = require("./generate-user-mapping");
const {
  getOpenProjectWorkPackages,
  createWorkPackage,
  updateWorkPackage,
  addComment,
  uploadAttachment,
  getWorkPackageTypes,
  getWorkPackageStatuses,
  getWorkPackageTypeId,
  getWorkPackageStatusId,
  getExistingAttachments,
  getExistingComments,
  getOpenProjectUsers,
  findExistingWorkPackage,
  JIRA_ID_CUSTOM_FIELD,
  requireJiraIdField,
  getWorkPackagePriorityId,
  getWorkPackagePriorities,
  addWatcher,
  getCustomFieldOptionsMap,
  typeMapping,
  setTypeMapping,
  getProjectCategories,
} = require("./openproject-client");

// Load custom field mapping (graceful fallback if not configured)
let customFieldMapping = [];
try {
  customFieldMapping = require("./custom-field-mapping");
  if (!Array.isArray(customFieldMapping)) customFieldMapping = [];
  if (customFieldMapping.length > 0) {
    console.log(`Loaded ${customFieldMapping.length} custom field mapping(s)`);
  }
} catch (e) {
  // No custom field mapping configured
}

// Create temp directory for attachments if it doesn't exist
const tempDir = path.join(__dirname, "temp");
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

let userMapping = null;

async function getOpenProjectUserId(jiraUser) {
  if (!jiraUser) {
    return null;
  }

  const openProjectUserId = userMapping[jiraUser.accountId];
  if (openProjectUserId) {
    return openProjectUserId;
  }

  return null;
}

async function migrateIssues(
  jiraProjectKey,
  openProjectId,
  isProd,
  specificIssues,
  skipUpdates,
  mapResponsible
) {
  console.log(
    `Starting migration for project ${jiraProjectKey} to OpenProject project ${openProjectId}`
  );
  console.log("Production mode:", isProd ? "yes" : "no");
  console.log(
    "Map Jira creator to OpenProject accountable:",
    mapResponsible ? "yes" : "no"
  );

  // Generate or load user mapping
  console.log("\nChecking user mapping...");
  try {
    // Try generated mapping first, fall back to the example template
    const mappingPath = fs.existsSync(
      path.join(__dirname, "user-mapping.generated.js")
    )
      ? "./user-mapping.generated"
      : "./user-mapping";
    userMapping = require(mappingPath);
    const shouldUpdate = await inquirer.prompt([
      {
        type: "confirm",
        name: "update",
        message: "Existing user mapping found. Would you like to update it?",
        default: false,
      },
    ]);
    if (shouldUpdate.update) {
      userMapping = await generateMapping();
    }
  } catch (error) {
    console.log("No existing user mapping found. Generating new mapping...");
    userMapping = await generateMapping();
  }

  // List available projects
  await listProjects();

  // Resolve Jira field names to IDs for name-based custom field mapping
  const jiraFieldNameToId = await resolveJiraFieldNames(customFieldMapping);

  // Get work package types and statuses
  const opTypes = await getWorkPackageTypes(openProjectId);
  await getWorkPackageStatuses();
  await getWorkPackagePriorities();
  await getOpenProjectUsers();

  // Auto-discover Jira issue types and build the full type mapping
  const jiraIssueTypes = await getJiraIssueTypes();
  const finalTypeMapping = {};

  console.log("\nJira → OpenProject type mapping:");
  for (const jiraType of jiraIssueTypes) {
    if (typeMapping[jiraType]) {
      // Manual override from type-mapping.js
      finalTypeMapping[jiraType] = typeMapping[jiraType];
      console.log(`  ✓ ${jiraType} → ${typeMapping[jiraType]} (override)`);
    } else {
      const match = opTypes.find(
        (t) => t.name.toLowerCase() === jiraType.toLowerCase()
      );
      if (match) {
        finalTypeMapping[jiraType] = match.name;
        console.log(`  ✓ ${jiraType} → ${match.name} (auto)`);
      } else {
        console.log(`  ✗ ${jiraType} → no match in OpenProject (will default to Task)`);
      }
    }
  }
  setTypeMapping(finalTypeMapping);

  // Fetch custom field options for list/multi_list custom fields
  let cfOptionsMap = null;
  const listFieldIds = customFieldMapping
    .filter((m) => m.type === "list" || m.type === "multi_list")
    .map((m) => m.openProjectField);
  if (listFieldIds.length > 0) {
    console.log("Fetching custom field options from OpenProject...");
    const typeIds = opTypes && opTypes.length > 0
      ? opTypes.map((t) => t.id)
      : [];
    cfOptionsMap = await getCustomFieldOptionsMap(
      listFieldIds,
      openProjectId,
      typeIds
    );
    console.log(
      `Fetched options for ${Object.keys(cfOptionsMap).length} custom field(s)`
    );
  }

  // Cache OpenProject work packages if skipUpdates is enabled
  let openProjectWorkPackagesCache = null;
  if (skipUpdates) {
    console.log("Caching OpenProject work packages...");
    openProjectWorkPackagesCache = await getOpenProjectWorkPackages(
      openProjectId
    );
    console.log(
      `Found ${openProjectWorkPackagesCache.size} work packages in OpenProject`
    );
  }

  // Build Jira fields list including custom fields from mapping
  const jiraFields = buildJiraFieldsList(customFieldMapping);

  // Get Jira issues
  const jiraIssues = specificIssues
    ? await getSpecificJiraIssues(jiraProjectKey, specificIssues, jiraFields)
    : await getAllJiraIssues(jiraProjectKey, jiraFields);

  console.log(`Found ${jiraIssues.length} Jira issues to process`);
  console.log("Issues will be processed in chronological order (oldest first)");

  // Build component-to-category mapping: use the form endpoint to discover
  // allowed category values (similar to how custom field options are resolved).
  const componentToCategoryMap = new Map();
  const componentNames = new Set();
  for (const issue of jiraIssues) {
    if (issue.fields.components && issue.fields.components.length > 0) {
      for (const component of issue.fields.components) {
        componentNames.add(component.name);
      }
    }
  }

  if (componentNames.size > 0) {
    console.log(`\nFound ${componentNames.size} unique Jira component(s): ${[...componentNames].join(", ")}`);

    // Fetch allowed category hrefs from the form endpoint
    const allowedCategories = await getProjectCategories(openProjectId);
    const categoryByName = new Map(allowedCategories.map(c => [c.name, c]));

    const missing = [];
    for (const name of componentNames) {
      const cat = categoryByName.get(name);
      if (cat) {
        componentToCategoryMap.set(name, `/api/v3/categories/${cat.id}`);
        console.log(`  ✓ Mapped component "${name}" → /api/v3/categories/${cat.id}`);
      } else {
        missing.push(name);
      }
    }

    if (missing.length > 0) {
      console.warn(
        `\n  ⚠ The following Jira components have no matching OpenProject category ` +
        `in this project. Create them manually in OpenProject (Project settings → ` +
        `Categories) and re-run: ${missing.join(", ")}`
      );
    }
  }

  // Process each issue
  let processed = 0;
  let skipped = 0;
  let errors = 0;
  let attachmentErrors = 0;
  let createdCount = 0;
  let updatedCount = 0;
  const issueToWorkPackageMap = new Map();
  const totalJiraIssues = jiraIssues.length;

  for (const issue of jiraIssues) {
    try {
      if (processed % 500 === 0) {
          console.log(`Progress: ${processed}/${totalJiraIssues} issues (created: ${createdCount}, skipped: ${skipped}, errors: ${errors}, attachmentErrors: ${attachmentErrors})`);
      }

      // Check if work package already exists
      let existingWorkPackage = null;
      if (skipUpdates) {
        existingWorkPackage = openProjectWorkPackagesCache.get(issue.key);
      } else {
        existingWorkPackage = await findExistingWorkPackage(
          issue.key,
          openProjectId
        );
      }

      if (existingWorkPackage && skipUpdates) {
        const jiraIdField = JIRA_ID_CUSTOM_FIELD;
        if (jiraIdField) {
          try {
            await updateWorkPackage(existingWorkPackage.id, {
              [`customField${jiraIdField}`]: issue.key,
            });
          } catch (error) {
            console.error(
              `Failed to set JIRA ID on existing work package ${existingWorkPackage.id}: ${error.message}`
            );
          }
        }
        issueToWorkPackageMap.set(issue.key, existingWorkPackage.id);
        skipped++;
        continue;
      }

      // Get assignee ID from mapping
      let assigneeId = null;
      let responsibleId = null;
      if (issue.fields.assignee) {
        assigneeId = await getOpenProjectUserId(issue.fields.assignee);
      }
      if (mapResponsible && issue.fields.creator) {
        responsibleId = await getOpenProjectUserId(issue.fields.creator);
      }

      // Create work package payload
      const payload = {
        _type: "WorkPackage",
        subject: issue.fields.summary,
        description: {
          raw: Buffer.from(
            convertAtlassianDocumentToText(issue.fields.description)
          ).toString("utf8"),
        },
        _links: {
          type: {
            href: `/api/v3/types/${getWorkPackageTypeId(
              issue.fields.issuetype.name
            )}`,
          },
          status: {
            href: `/api/v3/statuses/${getWorkPackageStatusId(
              issue.fields.status.name
            )}`,
          },
          priority: {
            href: `/api/v3/priorities/${getWorkPackagePriorityId(
              issue.fields.priority
            )}`,
          },
          project: {
            href: `/api/v3/projects/${openProjectId}`,
          },
        },
      };

      const jiraIdField = JIRA_ID_CUSTOM_FIELD;
      if (jiraIdField) {
        payload[`customField${jiraIdField}`] = issue.key;
      }

      // Add custom field values from mapping
      if (customFieldMapping.length > 0) {
        const customFieldsPayload = buildCustomFieldPayload(
          issue,
          customFieldMapping,
          userMapping,
          cfOptionsMap
        );
        for (const [key, value] of Object.entries(customFieldsPayload)) {
          if (key === "_links") {
            Object.assign(payload._links, value);
          } else {
            payload[key] = value;
          }
        }
      }

      // Add assignee if available
      if (assigneeId) {
        payload._links.assignee = {
          href: `/api/v3/users/${assigneeId}`,
        };
      }

      // Add responsible (accountable) if available
      if (responsibleId) {
        payload._links.responsible = {
          href: `/api/v3/users/${responsibleId}`,
        };
      }

      // Map first Jira component to OpenProject category
      if (issue.fields.components && issue.fields.components.length > 0) {
        const firstComponent = issue.fields.components[0].name;
        const categoryHref = componentToCategoryMap.get(firstComponent);
        if (categoryHref) {
          payload._links.category = { href: categoryHref };
          console.log(`Setting category for issue ${issue.key}: ${firstComponent} → ${categoryHref}`);
        }
        if (issue.fields.components.length > 1) {
          console.warn(
            `Issue ${issue.key} has ${issue.fields.components.length} components; only "${firstComponent}" mapped to category`
          );
        }
      }

      let workPackage;
      if (existingWorkPackage) {
        console.log(`Updating existing work package ${existingWorkPackage.id}`);
        // Remove status from update payload to avoid workflow transition errors
        if (payload._links?.status) {
          delete payload._links.status;
        }
        workPackage = await updateWorkPackage(existingWorkPackage.id, payload);
        updatedCount++;
      } else {
        console.log("Creating new work package");
        try {
          workPackage = await createWorkPackage(openProjectId, payload);
        } catch (createError) {
          if (
            createError.response?.status === 422 &&
            createError.response?.data?._embedded?.details?.attribute === "responsible"
          ) {
            console.log(
              `User ${responsibleId} is not allowed to be Accountable, retrying without responsible field`
            );
            delete payload._links.responsible;
            workPackage = await createWorkPackage(openProjectId, payload);
          } else {
            throw createError;
          }
        }
        createdCount++;

        // Ensure Jira ID is set via PATCH in case the creation payload
        // didn't persist it (e.g., custom field not in form configuration).
        // OpenProject's PATCH endpoint is more permissive than creation.
        if (jiraIdField && !workPackage[`customField${jiraIdField}`]) {
          try {
            workPackage = await updateWorkPackage(workPackage.id, {
              [`customField${jiraIdField}`]: issue.key,
            });
          } catch (patchError) {
            console.error(
              `Failed to set Jira ID on work package ${workPackage.id}: ${patchError.message}`
            );
          }
        }
      }

      issueToWorkPackageMap.set(issue.key, workPackage.id);

      // Process attachments
      if (issue.fields.attachment && issue.fields.attachment.length > 0) {
        const existingAttachments = await getExistingAttachments(
          workPackage.id
        );
        const existingAttachmentNames = existingAttachments.map(
          (a) => a.fileName
        );

        for (const attachment of issue.fields.attachment) {
          if (existingAttachmentNames.includes(attachment.filename)) {
            console.log(`Skipping existing attachment: ${attachment.filename}`);
            continue;
          }

          console.log(`Processing attachment: ${attachment.filename}`);
          const tempFilePath = path.join(tempDir, attachment.filename);
          const downloaded = await downloadAttachment(attachment.content, tempFilePath);
          if (!downloaded) {
            console.error(`Skipping upload for ${attachment.filename} due to download failure`);
            attachmentErrors++;
            continue;
          }
          await uploadAttachment(
            workPackage.id,
            tempFilePath,
            attachment.filename
          );
          try { fs.unlinkSync(tempFilePath); } catch (e) {}
        }
      }

      // Process comments
      if (issue.fields.comment && issue.fields.comment.comments.length > 0) {
        const existingComments = await getExistingComments(workPackage.id);
        const existingCommentTexts = existingComments.map((c) => c.comment.raw);

        for (const comment of issue.fields.comment.comments) {
          const commentText = convertAtlassianDocumentToText(comment.body);
          if (commentText) {
            const formattedComment = `${
              comment.author.displayName
            } wrote on ${new Date(
              comment.created
            ).toLocaleString()}:\n${commentText}`;

            if (existingCommentTexts.includes(formattedComment)) {
              console.log("Skipping existing comment");
              continue;
            }

            console.log("Adding comment");
            await addComment(workPackage.id, formattedComment);
          }
        }
      }

      // Add watchers if any
      if (issue.fields.watches?.watchCount > 0) {
        console.log("Adding watchers");
        const watchers = await getIssueWatchers(issue.key);
        for (const watcher of watchers.watchers) {
          const watcherId = await getOpenProjectUserId(watcher);
          if (watcherId) {
            await addWatcher(workPackage.id, watcherId);
          }
        }
      }

      processed++;
    } catch (error) {
      console.error(`Error processing ${issue.key}:`, error.message);
      if (error.response?.data) {
        console.error(
          "Error details:",
          JSON.stringify(error.response.data, null, 2)
        );
      }
      errors++;
    }
  }

  // Clean up temp directory
  if (fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true });
  }

  console.log("\n=== Migration Summary ===");
  console.log(`Total: ${processed + skipped} / ${totalJiraIssues}`);
  console.log(`Created: ${createdCount}`);
  console.log(`Updated: ${updatedCount}`);
  console.log(`Skipped (existing): ${skipped}`);
  console.log(`Errors: ${errors}`);
  console.log(`Attachment Errors: ${attachmentErrors}`);
  console.log("=========================\n");
  
  // Write detailed error log
  const errorLogPath = path.join(__dirname, "logs", `migration-errors-${Date.now()}.log`);
  const errorLogStream = fs.createWriteStream(errorLogPath, { flags: "a" });
  
  errorLogStream.write("=== Migration Error Summary ===\n");
  errorLogStream.write(`Timestamp: ${new Date().toISOString()}\n`);
  errorLogStream.write(`Total Issues Processed: ${processed + skipped}\n`);
  errorLogStream.write(`Total Errors: ${errors}\n`);
  errorLogStream.write(`Attachment Download Failures: ${attachmentErrors}\n`);
  errorLogStream.write("\n=== Error Details ===\n");
  
  // Note: For actual error details, we would need to track them during processing
  // This is a placeholder that can be expanded to log specific errors
  errorLogStream.write("Note: Detailed error tracking requires additional implementation.\n");
  errorLogStream.write("This log file provides a summary of error counts.\n");
  errorLogStream.write("For detailed error information, check the main migration log.\n");
  errorLogStream.end();
  
  console.log(`\nError summary written to: ${errorLogPath}`);

  return issueToWorkPackageMap;
}

// Resolve any human-readable Jira field names (e.g. "My Custom Field") in the
// mapping to their internal customfield_XXXXX IDs.  Entries that already
// use customfield_ IDs are left untouched.
async function resolveJiraFieldNames(mappings) {
  const needsResolving = mappings.filter(
    (m) => m.jiraField && !m.jiraField.startsWith("customfield_")
  );
  if (needsResolving.length === 0) return {};

  console.log("Resolving Jira field names to IDs...");
  const jiraFields = await getJiraCustomFields();
  const nameToId = {};

  for (const field of jiraFields) {
    nameToId[field.name] = field.id;
  }

  for (const m of needsResolving) {
    const id = nameToId[m.jiraField];
    if (id) {
      console.log(`  ${m.jiraField} → ${id}`);
      m.jiraField = id;
    } else {
      console.warn(
        `  WARNING: Jira field "${m.jiraField}" not found. It will be skipped.`
      );
    }
  }
  return nameToId;
}

// Build the Jira fields list by extending DEFAULT_FIELDS with custom field IDs
function buildJiraFieldsList(customFieldsMapping) {
  const customFieldIds = customFieldsMapping
    .map((m) => m.jiraField)
    .filter((f) => f && f.startsWith("customfield_"));
  if (customFieldIds.length === 0) return DEFAULT_FIELDS;
  return [...DEFAULT_FIELDS, ...customFieldIds].join(",");
}

// Extract the actual value from Jira's nested custom field format
function extractJiraValue(value) {
  if (value === null || value === undefined) return null;
  // Some Jira custom fields return single-element arrays even for single-select
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    if (value.length === 1) return extractJiraValue(value[0]);
    return value;
  }
  if (typeof value === "object") {
    if (value.value !== undefined) return value.value;
    if (value.name !== undefined) return value.name;
    if (value.content && typeof value.type === "string") {
      return convertAtlassianDocumentToText(value);
    }
    if (value.text !== undefined) return value.text;
    if (value.displayName !== undefined) return value.displayName;
    if (value.title !== undefined) return value.title;
    if (Object.keys(value).length === 0) return null;
    try {
      return JSON.stringify(value);
    } catch (e) {}
    return null;
  }
  return value;
}

// Extract array values from Jira multi-value custom fields
function extractJiraArrayValues(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((v) => extractJiraValue(v)).filter((v) => v !== null);
  }
  return [extractJiraValue(value)];
}

// Build custom field payload for OpenProject work package
function buildCustomFieldPayload(issue, mappings, userMapping, cfOptionsMap) {
  const fields = {};

  for (const m of mappings) {
    const jiraValue = issue.fields[m.jiraField];
    if (jiraValue === null || jiraValue === undefined) continue;

    const key = `customField${m.openProjectField}`;
    const type = m.type || "string";
    const options = cfOptionsMap ? cfOptionsMap[m.openProjectField] : null;

    switch (type) {
      case "string":
      case "text": {
        let val = extractJiraValue(jiraValue);
        if (val !== null && val !== undefined && val !== "") {
          if (typeof val === "object") {
            try {
              val = JSON.stringify(val);
            } catch (e) {
              val = String(val);
            }
          }
          fields[key] = String(val);
        }
        break;
      }
      case "integer": {
        const val = parseInt(extractJiraValue(jiraValue), 10);
        if (!isNaN(val)) fields[key] = val;
        break;
      }
      case "float": {
        const val = parseFloat(extractJiraValue(jiraValue));
        if (!isNaN(val)) fields[key] = val;
        break;
      }
      case "date": {
        const val = extractJiraValue(jiraValue);
        if (val) {
          fields[key] = String(val).split("T")[0];
        }
        break;
      }
      case "boolean": {
        const val = extractJiraValue(jiraValue);
        if (val !== null && val !== undefined) {
          fields[key] =
            val === true || val === "true" || val === "Yes";
        }
        break;
      }
      case "list": {
        let val = extractJiraValue(jiraValue);
        if (val !== null && val !== undefined) {
          if (m.values && m.values[val]) val = m.values[val];
          if (!options) {
            console.warn(
              `  ${key}: no option map available — skipping so the existing ` +
                `value is not cleared`
            );
            break;
          }
          if (options[val]) {
            if (!fields._links) fields._links = {};
            fields._links[key] = { href: options[val] };
          } else {
            console.warn(
              `  ${key}: value "${val}" not found among available options ` +
                `[${Object.keys(options).join(", ")}] — skipping so the ` +
                `existing value is not cleared`
            );
          }
        }
        break;
      }
      case "multi_list": {
        const vals = extractJiraArrayValues(jiraValue);
        if (vals.length > 0) {
          const mapped = m.values
            ? vals.map((v) => m.values[v] || v)
            : vals;
          if (!options) {
            console.warn(
              `  ${key}: no option map available — skipping so the existing ` +
                `value is not cleared`
            );
            break;
          }
          const hrefs = mapped
            .map((v) => options[v] ? { href: options[v] } : null)
            .filter(Boolean);
          if (hrefs.length > 0) {
            if (!fields._links) fields._links = {};
            fields._links[key] = hrefs;
          }
          const unmatched = mapped.filter((v) => !options[v]);
          if (unmatched.length > 0) {
            console.warn(
              `  ${key}: values [${unmatched.join(", ")}] not found among available options ` +
                `[${Object.keys(options).join(", ")}]`
            );
          }
        }
        break;
      }
      case "user": {
        // Jira user picker returns { accountId, displayName, ... }
        if (jiraValue && typeof jiraValue === "object") {
          let accountId = null;
          if (jiraValue.accountId) {
            accountId = jiraValue.accountId;
          } else {
            accountId = extractJiraValue(jiraValue);
          }
          if (accountId && userMapping && userMapping[accountId]) {
            if (!fields._links) fields._links = {};
            fields._links[key] = {
              href: `/api/v3/users/${userMapping[accountId]}`,
            };
          }
        }
        break;
      }
    }
  }

  return fields;
}

function convertAtlassianDocumentToText(document) {
  if (!document) return "";
  if (typeof document === "string") return document;

  try {
    return extractTextFromAdfNode(document).trim();
  } catch (error) {
    console.error("Error converting Atlassian document:", error);
    return "";
  }
}

function extractTextFromAdfNode(node) {
  if (!node || typeof node !== "object") return "";
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return node.attrs?.text || node.text || "";

  if (node.type === "bulletList" || node.type === "orderedList") {
    const items = (node.content || [])
      .map((item) => extractTextFromAdfNode(item))
      .filter(Boolean);
    return items.map((item) => `- ${item}`).join("\n");
  }

  if (node.type === "listItem") {
    return (node.content || [])
      .map((child) => extractTextFromAdfNode(child))
      .filter(Boolean)
      .join("\n");
  }

  if (node.type === "codeBlock") {
    return (node.content || [])
      .map((child) => extractTextFromAdfNode(child))
      .filter(Boolean)
      .join("\n");
  }

  if (node.type === "blockquote") {
    return (node.content || [])
      .map((child) => extractTextFromAdfNode(child))
      .filter(Boolean)
      .join("\n");
  }

  if (node.content) {
    const separator = node.type === "doc" ? "\n" : "";
    return (node.content || [])
      .map((child) => extractTextFromAdfNode(child))
      .filter(Boolean)
      .join(separator);
  }

  return "";
}

module.exports = {
  migrateIssues,
  extractJiraValue,
};
