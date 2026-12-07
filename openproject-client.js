require("dotenv").config();
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const FormData = require("form-data");

// OpenProject API configuration
const openProjectConfig = {
  baseURL: `${process.env.OPENPROJECT_HOST}/api/v3`,
  headers: {
    Authorization: `Basic ${Buffer.from(
      `apikey:${process.env.OPENPROJECT_API_KEY}`
    ).toString("base64")}`,
    "Content-Type": "application/json",
  },
};

// OpenProject enforces HTTPS and redirects http:// requests. A redirected
// POST is replayed as a GET by axios, which breaks write requests (e.g.
// /work_packages/form) and previously led to lost custom field values.
// Warn early; the missing-options guard below aborts before any writes.
const openProjectHost = process.env.OPENPROJECT_HOST || "";
if (openProjectHost && !/^https:\/\//i.test(openProjectHost)) {
  console.warn(
    `WARNING: OPENPROJECT_HOST is "${openProjectHost}" but OpenProject ` +
      `requires HTTPS (http:// requests are redirected). Set it to ` +
      `"https://..." to avoid failed or silently downgraded requests.`
  );
}

const openProjectApi = axios.create(openProjectConfig);

// Get the custom field ID from environment variable
// Required: the OpenProject custom field ID that stores the Jira issue key.
// Set JIRA_ID_CUSTOM_FIELD in your .env file.
const JIRA_ID_CUSTOM_FIELD = process.env.JIRA_ID_CUSTOM_FIELD
  ? parseInt(process.env.JIRA_ID_CUSTOM_FIELD, 10)
  : null;

function requireJiraIdField() {
  if (JIRA_ID_CUSTOM_FIELD === null) {
    console.error(
      "\nERROR: JIRA_ID_CUSTOM_FIELD is not configured.\n" +
      "Set it in your .env file to the OpenProject custom field ID\n" +
      "that stores the Jira issue key.\n"
    );
    throw new Error("JIRA_ID_CUSTOM_FIELD not configured");
  }
  return JIRA_ID_CUSTOM_FIELD;
}

// Store work package types and statuses
let workPackageTypes = null;
let workPackageStatuses = null;
let openProjectUsers = null;
let workPackagePriorities = null;

// Load mapping configs with graceful fallback to defaults
function loadMappingConfig(name, defaults) {
  try {
    const cfg = require(`./${name}`);
    if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
      console.log(`Loaded ${name} with ${Object.keys(cfg).length} mapping(s)`);
      return cfg;
    }
  } catch (e) {
    // Config file not present – use defaults
  }
  return { ...defaults };
}

let typeMapping = loadMappingConfig("type-mapping", {});

function setTypeMapping(mapping) {
  typeMapping = mapping;
}

const statusMapping = loadMappingConfig("status-mapping", {
  "To Do": "New",
  "In Progress": "In progress",
  Done: "Closed",
  Closed: "Closed",
  Resolved: "Closed",
});

const priorityMapping = loadMappingConfig("priority-mapping", {
  Highest: "Immediate",
  High: "High",
  Medium: "Normal",
  Low: "Low",
  Lowest: "Low",
});

async function getOpenProjectWorkPackages(projectId) {
  console.log("\n=== Caching OpenProject Work Packages ===");
  console.log("Fetching work packages from OpenProject...");

  let allWorkPackages = [];
  let page = 1;
  const pageSize = 100;
  let total = null;
  const workPackageMap = new Map();

  while (true) {
    console.log(`Fetching page ${page}...`);

    try {
      const response = await openProjectApi.get("/work_packages", {
        params: {
          filters: JSON.stringify([
            {
              project: {
                operator: "=",
                values: [projectId.toString()],
              },
            },
          ]),
          offset: page,
          pageSize: pageSize,
          sortBy: JSON.stringify([["id", "asc"]]),
        },
      });

      if (total === null) {
        total = parseInt(response.data.total);
        console.log(`Total work packages to fetch: ${total}`);
      }

      const workPackages = response.data._embedded.elements;
      if (!workPackages || workPackages.length === 0) {
        break;
      }

      // Log the first work package to see its structure
      if (page === 1) {
        console.log("\nExample work package structure:");
        console.log(JSON.stringify(workPackages[0], null, 2));
      }

      allWorkPackages = allWorkPackages.concat(workPackages);
      console.log(
        `Retrieved ${
          allWorkPackages.length
        } of ${total} work packages (${Math.round(
          (allWorkPackages.length / total) * 100
        )}%)`
      );

        // Map work packages by their Jira ID (skip if not configured)
      const jiraIdField = JIRA_ID_CUSTOM_FIELD;
      for (const wp of workPackages) {
        const jiraId = jiraIdField ? wp[`customField${jiraIdField}`] : null;
        if (jiraId) {
          workPackageMap.set(jiraId, wp);
        }
      }

      if (allWorkPackages.length >= total) {
        break;
      }

      page++;
      // Add a small delay between requests
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      console.error("Error fetching work packages:", error.message);
      throw error;
    }
  }

  console.log(
    `\nTotal work packages found in OpenProject: ${allWorkPackages.length}`
  );

  // Log cache summary
  const withJiraId = Array.from(workPackageMap.keys()).length;
  const withoutJiraId = allWorkPackages.length - withJiraId;
  console.log("\nCache Summary:");
  console.log(`- Total work packages: ${allWorkPackages.length}`);
  console.log(`- Work packages with Jira ID: ${withJiraId}`);
  console.log(`- Work packages without Jira ID: ${withoutJiraId}`);
  console.log(`- Cached ${withJiraId} work packages for quick lookup`);
  console.log("=======================================\n");

  return workPackageMap;
}

async function getAllWorkPackages(projectId, pageSize = 200) {
  let page = 1;
  let total = null;
  const allWorkPackages = [];

  while (true) {
    const response = await openProjectApi.get("/work_packages", {
      params: {
        filters: JSON.stringify([
          { project: { operator: "=", values: [projectId.toString()] } },
        ]),
        offset: page,
        pageSize,
        sortBy: JSON.stringify([["id", "asc"]]),
      },
    });

    if (total === null) {
      total = parseInt(response.data.total, 10);
    }

    const elements = response.data._embedded?.elements || [];
    allWorkPackages.push(...elements);

    if (elements.length === 0 || allWorkPackages.length >= total) {
      break;
    }

    page++;
  }

  return allWorkPackages;
}

async function getWorkPackagesByType(projectId, typeId) {
  const pageSize = 100;
  let page = 1;
  let total = null;
  let allWorkPackages = [];

  while (true) {
    const response = await openProjectApi.get("/work_packages", {
      params: {
        filters: JSON.stringify([
          { project: { operator: "=", values: [projectId.toString()] } },
          { type: { operator: "=", values: [typeId.toString()] } },
        ]),
        offset: page,
        pageSize,
        sortBy: JSON.stringify([["id", "asc"]]),
      },
    });

    if (total === null) {
      total = parseInt(response.data.total, 10);
    }

    const elements = response.data._embedded?.elements || [];
    allWorkPackages = allWorkPackages.concat(elements);

    if (elements.length === 0 || allWorkPackages.length >= total) {
      break;
    }

    page++;
  }

  return allWorkPackages;
}

async function getWorkPackage(workPackageId) {
  const response = await openProjectApi.get(`/work_packages/${workPackageId}`);
  return response.data;
}

async function deleteWorkPackage(workPackageId) {
  await openProjectApi.delete(`/work_packages/${workPackageId}`);
}

async function setParentWorkPackage(childId, parentId) {
  try {
    // Get current work package to check existing parent
    const currentWP = await openProjectApi.get(`/work_packages/${childId}`);
    const currentParentHref = currentWP.data._links?.parent?.href;
    const currentParentId = currentParentHref?.split("/").pop();

    if (currentParentId === parentId?.toString()) {
      console.log(
        `Work package ${childId} already has parent ${parentId}, skipping`
      );
      return;
    }

    if (parentId?.toString() === childId?.toString()) {
      console.log(
        `Cannot set parent: work package ${childId} cannot be its own parent`
      );
      return;
    }

    // If no parentId was passed, we're clearing the parent
    if (parentId === null) {
      await openProjectApi.patch(`/work_packages/${childId}`, {
        lockVersion: currentWP.data.lockVersion,
        _links: {
          parent: null,
        },
      });
      return;
    }

    // Check if proposed parent already has this WP as its parent (would create cycle)
    try {
      const parentWP = await openProjectApi.get(`/work_packages/${parentId}`);
      const parentParentHref = parentWP.data._links?.parent?.href;
      const parentParentId = parentParentHref?.split("/").pop();
      if (parentParentId === childId?.toString()) {
        console.log(
          `Cannot set parent: work package ${childId} is already the parent of ${parentId} (would create cycle)`
        );
        return;
      }
    } catch (e) {
      // If fetching parent fails, proceed anyway (attempt may also fail)
    }

    // Check if a relation exists between child and proposed parent (e.g. "partof" from epic links)
    // OpenProject rejects setting a parent if a relation already exists between the same pair
    try {
      const filter = { operator: "=", values: [childId.toString(), parentId.toString()] };
      const relResponse = await openProjectApi.get("/relations", {
        params: {
          filters: JSON.stringify([{ from: filter }, { to: filter }]),
        },
      });
      const existingRels = relResponse.data._embedded?.elements || [];
      for (const rel of existingRels) {
        console.log(
          `Deleting existing relation ID ${rel.id} (${rel.type}) between ${childId} and ${parentId} before setting parent`
        );
        await openProjectApi.delete(`/relations/${rel.id}`);
      }
    } catch (e) {
      // If relation check fails, proceed anyway (PATCH may also fail)
    }

    await openProjectApi.patch(`/work_packages/${childId}`, {
      lockVersion: currentWP.data.lockVersion,
      _links: {
        parent: {
          href: `/api/v3/work_packages/${parentId}`,
        },
      },
    });
  } catch (error) {
    console.error(
      `Error setting parent for work package ${childId}:`,
      error.message
    );
    if (error.response?.data) {
      console.error(
        "Error details:",
        JSON.stringify(error.response.data, null, 2)
      );
    }
    throw error;
  }
}

function getRelationEndpointId(relation, endpoint) {
  const href = relation?._links?.[endpoint]?.href;
  return href ? href.split("/").pop() : null;
}

function relationConnects(relation, firstId, secondId) {
  const fromId = getRelationEndpointId(relation, "from");
  const toId = getRelationEndpointId(relation, "to");
  const first = firstId?.toString();
  const second = secondId?.toString();

  return (
    (fromId === first && toId === second) ||
    (fromId === second && toId === first)
  );
}

async function getRelationsForWorkPackage(workPackageId) {
  const response = await openProjectApi.get(
    `/work_packages/${workPackageId}/relations`
  );
  return response.data._embedded?.elements || [];
}

async function findRelationBetween(firstId, secondId) {
  const relations = await getRelationsForWorkPackage(firstId);
  const found = relations.find((relation) =>
    relationConnects(relation, firstId, secondId)
  );
  if (found) return found;

  const reverseRelations = await getRelationsForWorkPackage(secondId);
  return (
    reverseRelations.find((relation) =>
      relationConnects(relation, firstId, secondId)
    ) || null
  );
}

async function createRelation(
  fromId,
  toId,
  type = "includes",
  description = "Created by Jira migration"
) {
  const response = await openProjectApi.post(
    `/work_packages/${fromId}/relations`,
    {
      type,
      description,
      _links: {
        to: {
          href: `/api/v3/work_packages/${toId}`,
        },
      },
    }
  );
  return response.data;
}

async function deleteRelation(relationId) {
  await openProjectApi.delete(`/relations/${relationId}`);
}

async function ensureRelation(fromId, toId, type = "includes", options = {}) {
  const { verify = false, dryRun = false } = options;

  if (fromId?.toString() === toId?.toString()) {
    throw new Error("Cannot create a relation from a work package to itself");
  }

  const existing = await findRelationBetween(fromId, toId);
  if (existing) {
    return { status: "exists", relation: existing };
  }

  if (verify) {
    return { status: "missing" };
  }

  if (dryRun) {
    return { status: "would-create" };
  }

  const relation = await createRelation(fromId, toId, type);
  return { status: "created", relation };
}

async function createWorkPackage(projectId, payload) {
  try {
    const response = await openProjectApi.post("/work_packages", {
      ...payload,
      _links: {
        ...payload._links,
        project: {
          href: `/api/v3/projects/${projectId}`,
        },
      },
    });
    return response.data;
  } catch (error) {
    console.error("Error creating work package:", error.message);
    if (error.response?.data) {
      console.error(
        "Error details:",
        JSON.stringify(error.response.data, null, 2)
      );
    }
    throw error;
  }
}

async function updateWorkPackage(workPackageId, payload) {
  try {
    // Get current work package to get its lock version
    const currentWP = await openProjectApi.get(
      `/work_packages/${workPackageId}`
    );

    // Remove _type from update payload and add lock version
    const { _type, ...updatePayload } = payload;
    updatePayload.lockVersion = currentWP.data.lockVersion;

    const response = await openProjectApi.patch(
      `/work_packages/${workPackageId}`,
      updatePayload
    );
    return response.data;
  } catch (error) {
    console.error(
      `Error updating work package ${workPackageId}:`,
      error.message
    );
    if (error.response?.data) {
      console.error(
        "Error details:",
        JSON.stringify(error.response.data, null, 2)
      );
    }
    throw error;
  }
}

async function addComment(workPackageId, comment) {
  try {
    await openProjectApi.post(`/work_packages/${workPackageId}/activities`, {
      comment: {
        raw: Buffer.from(comment).toString("utf8"),
      },
    });
  } catch (error) {
    console.error(
      `Error adding comment to work package ${workPackageId}:`,
      error.message
    );
    throw error;
  }
}

async function uploadAttachment(workPackageId, filePath, fileName, mimeType) {
  try {
    const formData = new FormData();
    formData.append("metadata", JSON.stringify({ fileName }));
    formData.append("file", fs.createReadStream(filePath));

    const response = await openProjectApi.post(
      `/work_packages/${workPackageId}/attachments`,
      formData,
      {
        headers: {
          ...openProjectConfig.headers,
          "Content-Type": "multipart/form-data",
        },
      }
    );
    return response.data;
  } catch (error) {
    console.error(
      `Error uploading attachment to work package ${workPackageId}:`,
      error.message
    );
    throw error;
  }
}

async function addWatcher(workPackageId, userId) {
  try {
    console.log(
      `Adding watcher (userId: ${userId}) to work package ${workPackageId}...`
    );
    await openProjectApi.post(`/work_packages/${workPackageId}/watchers`, {
      user: { href: `/api/v3/users/${userId}` },
    });
    console.log(
      `Successfully added watcher ${userId} to work package ${workPackageId}`
    );
  } catch (error) {
    // Ignore if watcher already exists (409 Conflict)
    if (error.response?.status === 409) {
      console.log(
        `Watcher ${userId} is already watching work package ${workPackageId}`
      );
    } else {
      console.error(
        `Error adding watcher ${userId} to work package ${workPackageId}:`,
        error.message
      );
      if (error.response?.data) {
        console.error(
          "Error details:",
          JSON.stringify(error.response.data, null, 2)
        );
      }
      if (error.response?.status === 404) {
        console.error(
          "This could mean either the work package or user doesn't exist"
        );
      } else if (error.response?.status === 403) {
        console.error(
          "This could mean insufficient permissions to add watchers"
        );
      }
    }
  }
}

async function listProjects() {
  try {
    let allProjects = [];
    let nextUrl = "/projects?pageSize=500";

    while (nextUrl) {
      const response = await openProjectApi.get(nextUrl);
      const projects = response.data._embedded.elements || [];
      allProjects = allProjects.concat(projects);

      const nextLink = response.data._links?.nextBy?.href;
      nextUrl = nextLink || null;
    }

    console.log("\nAvailable OpenProject Projects:");
    allProjects.forEach((project) => {
      console.log(`- ID: ${project.id}, Name: ${project.name}`);
    });
    return allProjects;
  } catch (error) {
    console.error("Error listing projects:", error.message);
    throw error;
  }
}

async function getWorkPackageTypes(projectId) {
  try {
    const endpoint = projectId
      ? `/projects/${projectId}/types`
      : "/types";
    const response = await openProjectApi.get(endpoint);
    workPackageTypes = response.data._embedded.elements;
    console.log("\nAvailable work package types:");
    workPackageTypes.forEach((type) => {
      console.log(`- ${type.name} (ID: ${type.id})`);
    });
    return workPackageTypes;
  } catch (error) {
    console.error("Error fetching work package types:", error.message);
    throw error;
  }
}

async function getWorkPackageStatuses() {
  try {
    const response = await openProjectApi.get("/statuses");
    workPackageStatuses = response.data._embedded.elements;
    console.log("\nAvailable work package statuses:");
    workPackageStatuses.forEach((status) => {
      console.log(`- ${status.name} (ID: ${status.id})`);
    });
    return workPackageStatuses;
  } catch (error) {
    console.error("Error fetching work package statuses:", error.message);
    throw error;
  }
}

async function getWorkPackagePriorities() {
  try {
    const response = await openProjectApi.get("/priorities");
    workPackagePriorities = response.data._embedded.elements;
    console.log("\nAvailable work package priorities:");
    workPackagePriorities.forEach((priority) => {
      console.log(`- ${priority.name} (ID: ${priority.id})`);
    });
    return workPackagePriorities;
  } catch (error) {
    console.error("Error fetching work package priorities:", error.message);
    throw error;
  }
}

function getWorkPackageTypeId(jiraIssueType) {
  console.log(`Mapping Jira type: ${jiraIssueType}`);
  const mappedType = typeMapping[jiraIssueType] || "Task"; // Default to Task if no mapping found 
  const typeObj = workPackageTypes.find(
    (t) => t.name.toLowerCase() === mappedType.toLowerCase()
  );
  if (!typeObj) {
    console.warn(
      `Could not find OpenProject type for ${jiraIssueType} (mapped to ${mappedType})`
    );
    return workPackageTypes[0].id;
  }
  console.log(
    `Mapped to OpenProject type: ${typeObj.name} (ID: ${typeObj.id})`
  );
  return typeObj.id;
}

function getWorkPackageStatusId(jiraStatus) {
  console.log(`Mapping Jira status: ${jiraStatus}`);
  const mappedStatus = statusMapping[jiraStatus] || "New"; // Default to New if no mapping found
  const statusObj = workPackageStatuses.find(
    (s) => s.name.toLowerCase() === mappedStatus.toLowerCase()
  );
  if (!statusObj) {
    console.warn(
      `Could not find OpenProject status for ${jiraStatus} (mapped to ${mappedStatus})`
    );
    return workPackageStatuses[0].id; // Default to first status
  }
  console.log(
    `Mapped to OpenProject status: ${statusObj.name} (ID: ${statusObj.id})`
  );
  return statusObj.id;
}

function getWorkPackagePriorityId(jiraPriority) {
  if (!jiraPriority) return null;

  console.log(`Mapping Jira priority: ${jiraPriority.name}`);
  const mappedPriority = priorityMapping[jiraPriority.name] || "Normal"; // Default to Normal if no mapping found
  const priorityObj = workPackagePriorities.find(
    (p) => p.name.toLowerCase() === mappedPriority.toLowerCase()
  );
  if (!priorityObj) {
    console.warn(
      `Could not find OpenProject priority for ${jiraPriority.name} (mapped to ${mappedPriority})`
    );
    return workPackagePriorities.find((p) => p.isDefault)?.id; // Default to the default priority
  }
  console.log(
    `Mapped to OpenProject priority: ${priorityObj.name} (ID: ${priorityObj.id})`
  );
  return priorityObj.id;
}

async function getExistingAttachments(workPackageId) {
  try {
    const response = await openProjectApi.get(
      `/work_packages/${workPackageId}/attachments`
    );
    return response.data._embedded.elements;
  } catch (error) {
    console.error(`Error getting existing attachments: ${error.message}`);
    return [];
  }
}

async function getExistingComments(workPackageId) {
  try {
    const response = await openProjectApi.get(
      `/work_packages/${workPackageId}/activities`
    );
    return response.data._embedded.elements.filter((e) => e.comment?.raw);
  } catch (error) {
    console.error(`Error getting existing comments: ${error.message}`);
    return [];
  }
}

async function getOpenProjectUsers() {
  try {
    const response = await openProjectApi.get("/users");
    openProjectUsers = response.data._embedded.elements;
    console.log("\nAvailable OpenProject users:");
    openProjectUsers.forEach((user) => {
      console.log(`- ${user.name} (ID: ${user.id}, Email: ${user.email})`);
    });
    return openProjectUsers;
  } catch (error) {
    console.error("Error fetching OpenProject users:", error.message);
    throw error;
  }
}

async function findExistingWorkPackage(jiraKey, projectId) {
  const fieldId = JIRA_ID_CUSTOM_FIELD;
  if (!fieldId) return null;

  try {
    const response = await openProjectApi.get("/work_packages", {
      params: {
        filters: JSON.stringify([
          { project: { operator: "=", values: [projectId.toString()] } },
          {
            [`customField${fieldId}`]: {
              operator: "=",
              values: [jiraKey],
            },
          },
        ]),
      },
    });

    const workPackages = response.data._embedded.elements;
    return workPackages.length > 0 ? workPackages[0] : null;
  } catch (error) {
    console.error(`Error finding existing work package: ${error.message}`);
    if (error.response?.data) {
      console.error(
        "Error details:",
        JSON.stringify(error.response.data, null, 2)
      );
    }
    return null;
  }
}

function getWorkPackageTypeName(typeId) {
  const type = workPackageTypes?.find((t) => t.id === typeId);
  return type ? type.name : "Unknown";
}

function getWorkPackageStatusName(statusId) {
  const status = workPackageStatuses?.find((s) => s.id === statusId);
  return status ? status.name : "Unknown";
}

async function getProjectCategories(projectId) {
  try {
    const response = await openProjectApi.get(`/workspaces/${projectId}/categories`);
    return response.data._embedded.elements || [];
  } catch (error) {
    console.error("Error fetching project categories:", error.message);
    return [];
  }
}

async function createCategory(projectId, name) {
  try {
    const response = await openProjectApi.post("/categories", {
      name,
      _links: {
        project: { href: `/api/v3/projects/${projectId}` }
      }
    });
    console.log(`Created category: ${name} (ID: ${response.data.id})`);
    return response.data;
  } catch (error) {
    console.error(`Error creating category "${name}":`, error.message);
    if (error.response) {
      console.error(`Status: ${error.response.status}, Body: ${JSON.stringify(error.response.data)}`);
    }
    return null;
  }
}

async function getCustomFieldOptionsMap(customFieldIds, projectId, typeIds) {
  const optionsMap = {};
  if (customFieldIds.length === 0) return optionsMap;

  const remaining = new Set(customFieldIds);
  let successfulForms = 0;

  for (const typeId of typeIds) {
    if (remaining.size === 0) break;

    try {
      const response = await openProjectApi.post("/work_packages/form", {
        _links: {
          project: { href: `/api/v3/projects/${projectId}` },
          type: { href: `/api/v3/types/${typeId}` },
        },
      });
      const schema = response.data._embedded?.schema;
      if (!schema) {
        console.warn(`Could not retrieve work package form schema for type ${typeId}`);
        continue;
      }
      successfulForms++;

      for (const fieldId of [...remaining]) {
        const key = `customField${fieldId}`;
        const fieldSchema = schema[key];
        if (!fieldSchema) continue;

        const allowedValues = fieldSchema._links?.allowedValues;
        if (allowedValues && allowedValues.length > 0) {
          const valueToHref = {};
          for (const av of allowedValues) {
            const value = av.title;
            if (value) {
              valueToHref[value] = av.href;
            }
          }
          optionsMap[fieldId] = valueToHref;
          remaining.delete(fieldId);
          console.log(
            `  Custom field ${fieldId}: found ${Object.keys(valueToHref).length} option(s) (type ${typeId})`
          );
        }
      }
    } catch (error) {
      console.warn(
        `Could not fetch options via form for type ${typeId}: ${error.message}`
      );
    }
  }

  if (Object.keys(optionsMap).length === 0 && successfulForms === 0) {
    throw new Error(
      `Could not resolve allowed values for any configured list custom field ` +
        `[${[...remaining].join(", ")}] because no form schema could be fetched. ` +
        `Aborting before writing to avoid clearing existing values. Check ` +
        `OPENPROJECT_HOST (must use https://) and the API credentials.`
    );
  }

  for (const fieldId of remaining) {
    console.warn(`  Custom field ${fieldId}: not found in any type schema`);
  }

  return optionsMap;
}

module.exports = {
  getOpenProjectWorkPackages,
  getAllWorkPackages,
  getWorkPackagesByType,
  getWorkPackage,
  deleteWorkPackage,
  setParentWorkPackage,
  getRelationsForWorkPackage,
  findRelationBetween,
  createRelation,
  deleteRelation,
  ensureRelation,
  createWorkPackage,
  updateWorkPackage,
  addComment,
  uploadAttachment,
  addWatcher,
  listProjects,
  getWorkPackageTypes,
  getWorkPackageStatuses,
  getWorkPackagePriorities,
  getWorkPackageTypeId,
  getWorkPackageStatusId,
  getWorkPackagePriorityId,
  getExistingAttachments,
  getExistingComments,
  getOpenProjectUsers,
  findExistingWorkPackage,
  getWorkPackageTypeName,
  getWorkPackageStatusName,
  typeMapping,
  setTypeMapping,
  statusMapping,
  priorityMapping,
  JIRA_ID_CUSTOM_FIELD,
  requireJiraIdField,
  getCustomFieldOptionsMap,
  getProjectCategories,
  createCategory,
};
