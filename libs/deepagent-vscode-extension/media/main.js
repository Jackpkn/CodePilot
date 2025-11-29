const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

const messagesContainer = $("messagesContainer");
const emptyState = $("emptyState");
const messageInput = $("messageInput");
const sendBtn = $("sendBtn");
const sendIcon = $("sendIcon");
const stopIcon = $("stopIcon");
const contextBadge = $("contextBadge");
const newChatBtn = $("newChatBtn");
const planSection = $("planSection");
const planContent = $("planContent");
const planArrow = $("planArrow");

let isProcessing = false;
let streamingElement = null;
let activeToolCards = new Map(); // Track active tool cards by tool name
window.currentApprovalData = null;

// ... (markdown-it setup) ...

// ... (event listeners) ...

window.togglePlan = () => {
  const isHidden = planContent.style.display === "none";
  planContent.style.display = isHidden ? "block" : "none";
  planArrow.style.transform = isHidden ? "rotate(0deg)" : "rotate(-90deg)";
};

function updatePlan(todos) {
  if (!todos || !Array.isArray(todos) || todos.length === 0) {
    // Don't hide if empty, just clear? Or hide?
    // If we have no plan, hide the section.
    // planSection.style.display = 'none';
    return;
  }
  planSection.style.display = "block";
  planContent.innerHTML = todos
    .map((todo) => {
      // Check for [x] or (x) or just "done" status if passed as object
      // Assuming string for now based on typical TodoListMiddleware
      let text =
        typeof todo === "string" ? todo : todo.task || todo.title || "";
      let isDone =
        typeof todo === "string"
          ? text.toLowerCase().startsWith("[x]") ||
          text.toLowerCase().startsWith("(x)")
          : todo.done;

      if (typeof todo === "string") {
        text = text.replace(/^\[[x ]\]\s*/i, "").replace(/^\([x ]\)\s*/i, "");
      }

      return `<div class="plan-item ${isDone ? "done" : ""}">
        <div class="plan-checkbox"></div>
        <span>${text}</span>
    </div>`;
    })
    .join("");
}

function updatePendingChanges(files) {
  let container = $("pendingChangesSection");
  if (!container) {
    container = document.createElement("div");
    container.id = "pendingChangesSection";
    container.className = "pending-changes-section";
    const inputWrapper = document.querySelector(".input-wrapper");
    if (inputWrapper) {
      inputWrapper.parentNode.insertBefore(container, inputWrapper);
    } else {
      document.body.appendChild(container);
    }
  }

  if (!files || files.length === 0) {
    container.style.display = "none";
    return;
  }

  container.style.display = "flex";
  container.innerHTML = `
        <div class="pending-header">
            <span>📝 Pending Changes (${files.length})</span>
        </div>
        <div class="pending-file-list">
            ${files
      .map(
        (f) => `
                <div class="pending-file-item" onclick="openFile('${f.fileName}')">
                    <div class="pending-file-info">
                        <div class="pending-file-name">
                            <span>📄</span>
                            ${f.fileName.split("/").pop()}
                        </div>
                        <div class="pending-file-stats">
                            <span class="stat-added">+${f.added}</span>
                            <span class="stat-deleted">-${f.deleted}</span>
                        </div>
                    </div>
                    <div class="pending-file-actions">
                        <button class="icon-btn accept" title="Accept" onclick="event.stopPropagation(); acceptFile('${f.fileName}')">
                            <svg viewBox="0 0 16 16"><path d="M13.78 4.22a.75.75 0 010 1.06l-7.25 7.25a.75.75 0 01-1.06 0L2.22 9.28a.75.75 0 011.06-1.06L6 10.94l6.72-6.72a.75.75 0 011.06 0z"></path></svg>
                        </button>
                        <button class="icon-btn reject" title="Reject" onclick="event.stopPropagation(); rejectFile('${f.fileName}')">
                            <svg viewBox="0 0 16 16"><path d="M3.72 3.72a.75.75 0 011.06 0L8 6.94l3.22-3.22a.75.75 0 111.06 1.06L9.06 8l3.22 3.22a.75.75 0 11-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 01-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 010-1.06z"></path></svg>
                        </button>
                    </div>
                </div>
            `
      )
      .join("")}
        </div>
        <div class="global-actions">
            <button class="global-btn accept" onclick="acceptAllChanges()">Accept All</button>
            <button class="global-btn reject" onclick="rejectAllChanges()">Reject All</button>
        </div>
    `;
}

window.acceptAllChanges = () => {
  vscode.postMessage({ type: "acceptAll" });
};

window.rejectAllChanges = () => {
  vscode.postMessage({ type: "rejectAll" });
};

window.acceptFile = (fileName) => {
  vscode.postMessage({ type: "acceptFile", fileName });
};

window.rejectFile = (fileName) => {
  vscode.postMessage({ type: "rejectFile", fileName });
};

window.openFile = (path) => {
  vscode.postMessage({ type: "openFile", path });
};

// ...

const md = window.markdownit({
  html: true,
  linkify: true,
  typographer: true,
  highlight: function (str, lang) {
    if (lang && Prism.languages[lang]) {
      try {
        const highlighted = Prism.highlight(str, Prism.languages[lang], lang);
        return `<div class="code-block">
                            <div class="code-header">
                                <span class="code-lang">${lang}</span>
                                <button class="copy-code-btn" onclick="copyCode(this)">Copy</button>
                            </div>
                            <pre class="language-${lang}"><code class="language-${lang}">${highlighted}</code></pre>
                        </div>`;
      } catch (__) { }
    }
    const escaped = md.utils.escapeHtml(str);
    return `<div class="code-block">
                    <div class="code-header">
                        <span class="code-lang">text</span>
                        <button class="copy-code-btn" onclick="copyCode(this)">Copy</button>
                    </div>
                    <pre class="language-text"><code class="language-text">${escaped}</code></pre>
                </div>`;
  },
});

messageInput.addEventListener("input", () => {
  messageInput.style.height = "auto";
  messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + "px";
});

function sendMessage() {
  const text = messageInput.value.trim();
  if (!text || isProcessing) {
    return;
  }
  vscode.postMessage({ type: "send", text });
  messageInput.value = "";
  messageInput.style.height = "auto";
}

sendBtn.addEventListener("click", () => {
  if (isProcessing) {
    vscode.postMessage({ type: "cancel" });
  } else {
    sendMessage();
  }
});

messageInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

newChatBtn.addEventListener("click", () =>
  vscode.postMessage({ type: "newChat" })
);

const moveSideBtn = document.getElementById("moveSideBtn");
if (moveSideBtn) {
  moveSideBtn.addEventListener("click", () => {
    vscode.postMessage({ type: "moveView" });
  });
}

window.sendSuggestion = (text) => {
  messageInput.value = text;
  messageInput.focus();
  messageInput.dispatchEvent(new Event("input"));
};

function scrollToBottom() {
  requestAnimationFrame(() => {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  });
}

function escapeHtml(text) {
  return text.replace(
    /[&<>"']/g,
    (m) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[
      m
    ])
  );
}

function createMessageWrapper(role) {
  emptyState.style.display = "none";
  const wrapper = document.createElement("div");
  wrapper.className = `message-wrapper ${role}`;
  wrapper.innerHTML = `<div class="message-content"></div>`;
  messagesContainer.appendChild(wrapper);
  scrollToBottom();
  return wrapper.querySelector(".message-content");
}

function createSystemMessage(text) {
  emptyState.style.display = "none";
  const div = document.createElement("div");
  div.className = "system-message";
  div.textContent = text;
  messagesContainer.appendChild(div);
  scrollToBottom();
  return div;
}

function setProcessingState(processing) {
  isProcessing = processing;
  sendIcon.style.display = processing ? "none" : "block";
  stopIcon.style.display = processing ? "block" : "none";
  sendBtn.classList.toggle("stop", processing);
  sendBtn.title = processing ? "Stop Generation" : "Send Message";
}

function showThinkingIndicator() {
  removeThinkingIndicator();
  const div = document.createElement("div");
  div.className = "thinking-indicator";
  div.innerHTML = `<div class="spinner"></div><span>Thinking...</span>`;
  messagesContainer.appendChild(div);
  scrollToBottom();
}

function removeThinkingIndicator() {
  const indicator = document.querySelector(".thinking-indicator");
  if (indicator) {
    indicator.remove();
  }
}

window.copyCode = (btn) => {
  const codeBlock = btn.closest(".code-block");
  const code = codeBlock.querySelector("code").innerText;
  navigator.clipboard.writeText(code).then(() => {
    const originalText = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => {
      btn.textContent = originalText;
    }, 2000);
  });
};

function processMarkdown(content) {
  const codeBlocks = [];
  let processedContent = content.replace(/```([\s\S]*?)```/g, (match, code) => {
    const langMatch = code.match(/^([\w]+)\s*([\s\S]*)/);
    const lang = langMatch ? langMatch[1] : "text";
    const codeContent = langMatch ? langMatch[2] : code.trim();

    let highlightedCode = "";
    if (lang && Prism.languages[lang]) {
      try {
        highlightedCode = Prism.highlight(
          codeContent,
          Prism.languages[lang],
          lang
        );
      } catch (e) {
        highlightedCode = md.utils.escapeHtml(codeContent);
      }
    } else {
      highlightedCode = md.utils.escapeHtml(codeContent);
    }

    const blockId =
      "code-block-" + Date.now() + "-" + Math.floor(Math.random() * 10000);
    codeBlocks.push({
      id: blockId,
      html: `<div class="code-block">
                        <div class="code-header">
                            <span class="code-lang">${lang}</span>
                            <button class="copy-code-btn" onclick="copyCode(this)">Copy</button>
                        </div>
                        <pre class="language-${lang}"><code class="language-${lang}">${highlightedCode}</code></pre>
                    </div>`,
    });

    return `<div id="${blockId}"></div>`;
  });

  const processedMarkdown = md.render(processedContent);

  let finalContent = processedMarkdown;
  codeBlocks.forEach((block) => {
    finalContent = finalContent.replace(
      new RegExp(
        `<div id="${block.id.replace(/[.*+?^$()|[\]\\]/g, "\\$&")}"></div>`,
        "g"
      ),
      block.html
    );
  });

  return finalContent;
}

window.addEventListener("message", (event) => {
  const data = event.data;

  switch (data.type) {
    case "user":
      const userMsg = createMessageWrapper("user");
      userMsg.textContent = data.text;
      break;

    case "system":
      createSystemMessage(data.text);
      break;

    case "thinking":
      showThinkingIndicator();
      break;

    case "tool": {
      removeThinkingIndicator();

      // IMPORTANT: Break the current text stream so tool cards appear in order
      if (streamingElement) {
        streamingElement.classList.remove("streaming-cursor");
        streamingElement = null;
      }

      const toolName = data.tool;

      // Handle Plan Updates
      if (toolName === "write_todos") {
        const todos = data.args?.todos || data.args?.tasks || [];
        updatePlan(todos);
        // We don't show a card for plan updates to keep chat clean
        return;
      }

      const isComplete =
        data.status === "complete" || data.output !== undefined;

      // Helper to get filename from path
      const getFileName = (path) => (path ? path.split(/[/\\]/).pop() : "");

      // Helper to get file icon based on extension
      const getFileIcon = (path) => {
        if (!path) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/></svg>';
        }
        const ext = path.split(".").pop().toLowerCase();

        // Simple mapping for common types
        if (["js", "jsx", "ts", "tsx"].includes(ext)) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="#f1e05a"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/><path d="M6 8h2v1H6v1h2v1H6v1h3V7H6z"/></svg>';
        }
        if (["py", "pyc"].includes(ext)) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="#3572A5"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/><path d="M6 8h4v4H6z"/></svg>';
        }
        if (["html", "htm"].includes(ext)) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="#e34c26"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/><path d="M6 7h4v1H6zm0 2h4v1H6z"/></svg>';
        }
        if (["css", "scss", "less"].includes(ext)) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="#563d7c"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/><path d="M6 7h4v1H6zm0 2h4v1H6z"/></svg>';
        }
        if (["json", "yaml", "yml"].includes(ext)) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="#f1e05a"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/><path d="M5 7h2v1H5zm0 2h2v1H5zm3-2h3v1H8zm0 2h3v1H8z"/></svg>';
        }
        if (["md", "txt"].includes(ext)) {
          return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="#b07219"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/><path d="M5 7h6v1H5zm0 2h6v1H5zm0 2h4v1H5z"/></svg>';
        }

        // Default icon
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8z"/></svg>';
      };

      // Helper to create clickable file link (using data attribute for CSP compliance)
      const createFileLink = (path) => {
        if (!path) {
          return "file";
        }
        const fileName = getFileName(path);
        const icon = getFileIcon(path);
        // We only need to escape quotes for the attribute value
        const escapedPath = path.replace(/"/g, "&quot;");
        return `<span class="file-link" data-path="${escapedPath}" title="${escapedPath}">${icon}${fileName}</span>`;
      };

      let displayText = toolName;
      let detail = "";

      // Create human-readable descriptions with just filenames
      if (toolName === "ls") {
        const dirName = getFileName(data.args?.path) || "directory";
        displayText = `Listing ${dirName}`;
      } else if (toolName === "read_file") {
        displayText = `Reading ${createFileLink(data.args?.file_path)}`;
      } else if (toolName === "write_file") {
        displayText = `Writing ${createFileLink(data.args?.file_path)}`;
      } else if (toolName === "edit_file") {
        displayText = `Editing ${createFileLink(data.args?.file_path)}`;
      } else if (toolName === "shell") {
        const cmd = data.args?.command || "";
        displayText = `Running ${cmd.length > 20 ? cmd.substring(0, 20) + "..." : cmd
          }`;
        detail = cmd;
      } else if (toolName === "grep") {
        const pattern = data.args?.pattern || "pattern";
        const path = data.args?.path;
        displayText = `Searching "${pattern}"${path ? ` in ${createFileLink(path)}` : ""
          }`;
      } else if (toolName === "glob") {
        const pattern = data.args?.pattern || "pattern";
        const path = data.args?.path;
        displayText = `Finding "${pattern}"${path ? ` in ${createFileLink(path)}` : ""
          }`;
      }

      // Track active cards by tool name to handle completion without args
      let toolCards = activeToolCards.get(toolName) || [];
      let toolCard = null;

      if (!isComplete) {
        // Create new card
        toolCard = document.createElement("div");
        toolCard.className = "activity-card tool-activity";
        // Compact layout: Icon | Title (with filename)
        toolCard.innerHTML = `
                    <div class="activity-icon">
                        <div class="spinner-small"></div>
                    </div>
                    <div class="activity-content">
                        <div class="activity-title">${displayText}</div>
                    </div>
                `;
        messagesContainer.appendChild(toolCard);

        // Add to tracking
        toolCards.push(toolCard);
        activeToolCards.set(toolName, toolCards);
        scrollToBottom();
      } else {
        // Find the most recent incomplete card for this tool
        // We iterate backwards to find the last one that isn't complete
        for (let i = toolCards.length - 1; i >= 0; i--) {
          if (!toolCards[i].classList.contains("complete")) {
            toolCard = toolCards[i];
            break;
          }
        }

        // Update card if found
        if (toolCard) {
          toolCard.classList.add("complete");
          const iconEl = toolCard.querySelector(".activity-icon");
          if (iconEl) {
            iconEl.innerHTML =
              '<svg class="check-icon" viewBox="0 0 16 16"><path d="M13.78 4.22a.75.75 0 010 1.06l-7.25 7.25a.75.75 0 01-1.06 0L2.22 9.28a.75.75 0 011.06-1.06L6 10.94l6.72-6.72a.75.75 0 011.06 0z"></path></svg>';
          }

          // Clean up tracking: remove this card from the array
          // We keep it in the DOM, but stop tracking it for updates
          const index = toolCards.indexOf(toolCard);
          if (index > -1) {
            toolCards.splice(index, 1);
            activeToolCards.set(toolName, toolCards);
          }
        }
      }
      break;
    }

    case "stream_start":
      removeThinkingIndicator();
      streamingElement = createMessageWrapper("assistant");
      streamingElement.classList.add("streaming-cursor");
      break;

    case "stream_token":
      if (streamingElement) {
        streamingElement.innerHTML = processMarkdown(data.content);
        scrollToBottom();
      } else {
        streamingElement = createMessageWrapper("assistant");
        streamingElement.classList.add("streaming-cursor");
        streamingElement.innerHTML = processMarkdown(data.content);
        scrollToBottom();
      }
      break;

    case "stream_end":
      if (streamingElement) {
        streamingElement.classList.remove("streaming-cursor");
        streamingElement.innerHTML = processMarkdown(data.content);
        streamingElement = null;
      }
      setProcessingState(false);
      break;

    case "approval": {
      removeThinkingIndicator();
      const card = document.createElement("div");
      card.className = "card approval-card";

      // Store data for diff view
      window.currentApprovalData = data;

      let diffBtn = "";
      if (data.tool === "write_file" || data.tool === "edit_file") {
        diffBtn = `<button class="approval-btn diff-btn" onclick="viewDiff()">🔍 Review Changes</button>`;
      }

      card.innerHTML = `
                <div class="card-header">⚠️ ${escapeHtml(
        data.description || "Approval Required"
      )}</div>
                ${data.args?.command
          ? `<div class="card-content">$ ${escapeHtml(
            data.args.command
          )}</div>`
          : ""
        }
                <div class="approval-actions">
                    <button class="approval-btn allow" onclick="approve()">✓ Allow</button>
                    <button class="approval-btn deny" onclick="deny()">✗ Deny</button>
                    ${diffBtn}
                </div>
            `;
      messagesContainer.appendChild(card);
      scrollToBottom();
      break;
    }

    case "pending_changes":
      updatePendingChanges(data.files);
      break;

    case "approval_result": {
      createSystemMessage(data.approved ? "✓ Approved" : "✗ Denied");
      if (data.response) {
        const assistantMsg = createMessageWrapper("assistant");
        assistantMsg.innerHTML = processMarkdown(data.response);
      }
      break;
    }

    case "error":
      removeThinkingIndicator();
      createSystemMessage("❌ " + data.text);
      setProcessingState(false);
      break;

    case "done":
      removeThinkingIndicator();
      setProcessingState(false);
      break;

    case "cancelled":
      removeThinkingIndicator();
      createSystemMessage("⏹ Cancelled");
      setProcessingState(false);
      break;

    case "reset":
      messagesContainer.innerHTML = "";
      messagesContainer.appendChild(emptyState);
      emptyState.style.display = "flex";
      streamingElement = null;
      setProcessingState(false);
      // Clear plan
      planSection.style.display = "none";
      planContent.innerHTML = "";
      break;
      e;

    case "context":
      contextBadge.textContent = data.text;
      contextBadge.classList.add("visible");
      setTimeout(() => contextBadge.classList.remove("visible"), 4000);
      break;

    case "set_input":
      messageInput.value = data.text;
      messageInput.focus();
      messageInput.dispatchEvent(new Event("input"));
      break;

    case "mode_changed":
      if (data.mode === "agent") {
        document.body.classList.add("agent-mode");
      } else {
        document.body.classList.remove("agent-mode");
      }
      break;
  }
});

window.approve = () => {
  vscode.postMessage({ type: "approve" });
  document
    .querySelectorAll(".approval-btn")
    .forEach((btn) => (btn.disabled = true));
};
window.deny = () => {
  vscode.postMessage({ type: "reject" });
  document
    .querySelectorAll(".approval-btn")
    .forEach((btn) => (btn.disabled = true));
};

window.viewDiff = () => {
  if (window.currentApprovalData) {
    vscode.postMessage({
      type: "viewDiff",
      tool: window.currentApprovalData.tool,
      args: window.currentApprovalData.args,
    });
  }
};

window.openFile = (path) => {
  if (!path) {
    return;
  }
  vscode.postMessage({ type: "openFile", path });
};

// Handle file link clicks via delegation
document.addEventListener("click", (e) => {
  if (e.target.classList.contains("file-link")) {
    const path = e.target.getAttribute("data-path");
    if (path) {
      window.openFile(path);
    }
  }
});

messageInput.focus();
