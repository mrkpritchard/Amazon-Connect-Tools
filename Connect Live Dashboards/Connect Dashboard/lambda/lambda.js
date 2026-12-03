const { ConnectClient, GetCurrentUserDataCommand, GetCurrentMetricDataCommand, ListQueuesCommand, DescribeUserCommand, GetMetricDataV2Command } = require('@aws-sdk/client-connect');
const { verifyCognitoToken, getGroups, isConfigured } = require('./cognito-jwt');

// Optional: only members of these Cognito groups may use the API. Empty = any user of your pool/app client.
const ALLOWED_GROUPS = (process.env.ALLOWED_GROUPS || '').split(',').map((g) => g.trim()).filter(Boolean);

// Headers (CORS is handled by Lambda Function URL configuration)
const headers = {
  'Content-Type': 'application/json'
};

// Connect Instance IDs by region
const INSTANCE_IDS = {
  'us-east-1': 'YOUR_CONNECT_INSTANCE_ID',
  'eu-central-1': 'YOUR_CONNECT_INSTANCE_ID',
  'ap-northeast-1': 'YOUR_CONNECT_INSTANCE_ID',
  'ap-southeast-1': 'YOUR_CONNECT_INSTANCE_ID'
};

// Agent display-name cache, keyed by "instanceId:agentId". Survives across
// invocations on a warm Lambda container so a transient DescribeUser
// throttle/error falls back to the last-known name instead of the raw ID.
const agentNameCache = new Map();

// AWS account that owns this Lambda; resolved per invocation and used to build Connect ARNs.
let accountId;

exports.handler = async (event, context) => {
  accountId = context.invokedFunctionArn.split(':')[4];

  // The Function URL has AuthType NONE, so every request is authenticated here. Fails closed until configured.
  if (!isConfigured()) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Authentication is not configured. Set CognitoUserPoolId and CognitoAppClientId in the SAM stack.' }) };
  }
  const authHeader = (event.headers && (event.headers.authorization || event.headers.Authorization)) || '';
  let claims;
  try {
    claims = await verifyCognitoToken(authHeader.replace(/^Bearer\s+/i, ''));
  } catch (err) {
    if (err.message.startsWith('JWKS')) {
      console.error('JWKS retrieval failed:', err.message);
      return { statusCode: 503, headers, body: JSON.stringify({ error: 'Authentication service unavailable' }) };
    }
    return { statusCode: 401, headers, body: JSON.stringify({ error: 'Unauthorized' }) };
  }
  if (ALLOWED_GROUPS.length > 0 && !getGroups(claims).some((g) => ALLOWED_GROUPS.includes(g))) {
    return { statusCode: 403, headers, body: JSON.stringify({ error: 'Forbidden' }) };
  }

  try {
    const params = event.queryStringParameters || {};
    const action = params.action;
    const region = params.region || 'us-east-1';
    const instanceId = INSTANCE_IDS[region];

    if (!instanceId) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'Invalid region specified' })
      };
    }

    const client = new ConnectClient({ region });

    switch (action) {
      case 'listQueues':
        return await handleListQueues(client, instanceId);
      
      case 'getDashboardData':
        const queueIds = params.queues && params.queues.trim() !== '' 
          ? params.queues.split(',').filter(id => id.trim() !== '') 
          : [];
        const timezone = params.timezone || 'UTC';
        return await handleGetDashboardData(client, instanceId, region, queueIds, timezone);
      
      case 'getServiceLevel': {
        const slQueueIds = params.queues && params.queues.trim() !== ''
          ? params.queues.split(',').filter(id => id.trim() !== '')
          : [];
        const slTimezone = params.timezone || 'UTC';
        const slThreshold = parseInt(params.threshold) || 30;
        return await handleGetServiceLevel(client, instanceId, region, slQueueIds, slTimezone, slThreshold);
      }

      case 'getCallVolumeChart': {
        const chartQueueIds = params.queues && params.queues.trim() !== ''
          ? params.queues.split(',').filter(id => id.trim() !== '')
          : [];
        const chartTimezone = params.timezone || 'UTC';
        const chartTimeRange = params.timeRange || 'currentWeek';
        return await handleGetCallVolumeChart(client, instanceId, region, chartQueueIds, chartTimeRange, chartTimezone);
      }

      case 'getAgentStatus': {
        const agentQueueIds = params.queues && params.queues.trim() !== ''
          ? params.queues.split(',').filter(id => id.trim() !== '')
          : [];
        const agents = await getAgentData(client, instanceId, agentQueueIds);
        return { statusCode: 200, headers, body: JSON.stringify({ agents }) };
      }

      case 'getCallStats': {
        const csQueueIds = params.queues && params.queues.trim() !== ''
          ? params.queues.split(',').filter(id => id.trim() !== '')
          : [];
        const csTimezone = params.timezone || 'UTC';
        const historical = await getHistoricalMetrics(client, instanceId, region, csQueueIds, csTimezone);
        return { statusCode: 200, headers, body: JSON.stringify(historical.callStats) };
      }

      case 'getAgentPerformance': {
        const apQueueIds = params.queues && params.queues.trim() !== ''
          ? params.queues.split(',').filter(id => id.trim() !== '')
          : [];
        const apTimezone = params.timezone || 'UTC';
        return await handleGetAgentPerformance(client, instanceId, region, apQueueIds, apTimezone);
      }

      case 'getWallboardData': {
        const wbQueueIds = params.queues && params.queues.trim() !== ''
          ? params.queues.split(',').filter(id => id.trim() !== '')
          : [];
        const wbTimezone = params.timezone || 'UTC';
        return await handleGetWallboardData(client, instanceId, region, wbQueueIds, wbTimezone);
      }

      default:
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: 'Invalid action specified' })
        };
    }
  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ 
        error: 'Internal server error',
        message: error.message 
      })
    };
  }
};

// List all queues in the Connect instance
async function handleListQueues(client, instanceId) {
  try {
    let allQueues = [];
    let nextToken = null;

    // Fetch all queues with pagination
    do {
      const command = new ListQueuesCommand({
        InstanceId: instanceId,
        MaxResults: 100,
        NextToken: nextToken
      });

      const response = await client.send(command);
      
      // Add queues from this page
      const pageQueues = (response.QueueSummaryList || [])
        .filter(queue => {
          // Exclude empty names and QuickConnect queues
          if (!queue.Name || queue.Name.trim() === '') return false;
          if (queue.Name.startsWith('QuickConnect')) return false;
          return true;
        })
        .map(queue => ({
          id: queue.Id,
          arn: queue.Arn,
          name: queue.Name
        }));
      
      allQueues = allQueues.concat(pageQueues);
      nextToken = response.NextToken;
      
    } while (nextToken);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ queues: allQueues })
    };
  } catch (error) {
    console.error('Error listing queues:', error);
    throw error;
  }
}

// Get dashboard data: agents and queue metrics
async function handleGetDashboardData(client, instanceId, region, queueIds, timezone) {
  try {
    
    // Get queue metrics in parallel (real-time). Agent data is fetched
    // separately per-tile via the getAgentStatus action (the frontend never
    // reads this response's `agents` field) - fetching it here too just
    // doubled DescribeUser calls and increased throttling risk.
    const [queueMetrics, historicalMetrics, queueHistStats] = await Promise.all([
      getQueueMetrics(client, instanceId, queueIds),
      getHistoricalMetrics(client, instanceId, region, queueIds, timezone),
      getQueueHistoricalStats(client, instanceId, region, queueIds, timezone)
    ]);

    // Merge per-queue AHT/abandoned/queued (used by Queue Stat tiles) onto each queue's metrics
    queueMetrics.forEach(q => {
      const stats = queueHistStats[q.queueId] || { aht: 0, abandoned: 0, queued: 0, abandonRate: 0 };
      q.aht = stats.aht;
      q.abandoned = stats.abandoned;
      q.queued = stats.queued;
      q.abandonRate = stats.abandonRate;
    });

    // Calculate call statistics from historical metrics
    const callStats = historicalMetrics.callStats;
    
    // Calculate service level from historical metrics
    const serviceLevel = historicalMetrics.serviceLevel;

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        queueMetrics: queueMetrics,
        callStats: callStats,
        serviceLevel: serviceLevel
      })
    };
  } catch (error) {
    console.error('Error getting dashboard data:', error);
    throw error;
  }
}

// Handle getServiceLevel action - returns service level for specific queues and threshold
async function handleGetServiceLevel(client, instanceId, region, queueIds, timezone, threshold) {
  try {
    if (queueIds.length === 0) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ percentage: 0, threshold: threshold, target: 80 })
      };
    }

    const metrics = await getHistoricalMetrics(client, instanceId, region, queueIds, timezone, threshold);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(metrics.serviceLevel)
    };
  } catch (error) {
    console.error('Error getting service level:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Failed to get service level', message: error.message })
    };
  }
}

// Run async mapper over items with limited concurrency (avoids bursting AWS API TPS quotas)
async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Get current agent status data
async function getAgentData(client, instanceId, queueIds) {
  try {
    const filters = {
      Queues: queueIds.length > 0 ? queueIds : undefined
    };

    const command = new GetCurrentUserDataCommand({
      InstanceId: instanceId,
      Filters: filters,
      MaxResults: 100
    });

    const response = await client.send(command);
    
    // Get active agents first
    const activeAgents = (response.UserDataList || [])
      .map(userData => {
        const agent = userData.User;
        
        // Try multiple possible status field names
        let status = userData.Status?.StatusName || 
                      userData.Status?.Name || 
                      userData.AgentStatusName ||
                      'Unknown';
        
        let statusDuration = userData.Status?.StatusStartTimestamp 
          ? Math.floor((Date.now() - new Date(userData.Status.StatusStartTimestamp).getTime()) / 1000)
          : 0;

        // Check if agent has active contacts — overrides display status
        const activeContacts = userData.Contacts || [];
        if (activeContacts.length > 0) {
          const contact = activeContacts[0];
          const contactState = contact.AgentContactState || contact.ContactState;
          if (contactState === 'CONNECTED' || contactState === 'CONNECTED_ONHOLD') {
            status = 'Connected';
            if (contact.ConnectedToAgentTimestamp) {
              statusDuration = Math.floor((Date.now() - new Date(contact.ConnectedToAgentTimestamp).getTime()) / 1000);
            }
          } else if (contactState === 'INCOMING' || contactState === 'PENDING' || contactState === 'CONNECTING') {
            status = 'Ringing';
            statusDuration = 0;
          } else if (contactState === 'ENDED') {
            status = 'After Call Work';
            if (contact.StateStartTimestamp) {
              statusDuration = Math.floor((Date.now() - new Date(contact.StateStartTimestamp).getTime()) / 1000);
            }
          }
        }

        // Filter out Offline and LoggedOut agents
        if (status === 'Offline' || status === 'LoggedOut') {
          return null;
        }

        return {
          id: agent?.Id,
          arn: agent?.Arn,
          username: agent?.Username,
          status: status,
          statusDuration: statusDuration,
          routingProfile: userData.RoutingProfile?.Name
        };
      })
      .filter(agent => agent !== null);

    // Fetch full names for all active agents, in small batches to avoid
    // bursting past the DescribeUser TPS quota (which causes throttling and
    // makes the UI flicker between the resolved name and the raw agent ID).
    const agentsWithNames = await mapWithConcurrency(activeAgents, 5, async (agent) => {
      const cacheKey = `${instanceId}:${agent.id}`;
      try {
        const describeCommand = new DescribeUserCommand({
          InstanceId: instanceId,
          UserId: agent.id
        });
        const userDetails = await client.send(describeCommand);
        const firstName = userDetails.User?.IdentityInfo?.FirstName || '';
        const lastName = userDetails.User?.IdentityInfo?.LastName || '';
        const fullName = `${firstName} ${lastName}`.trim() || agent.username || agent.id;

        agentNameCache.set(cacheKey, fullName);
        return {
          ...agent,
          name: fullName
        };
      } catch (err) {
        console.error(`Error fetching name for agent ${agent.id}:`, err);
        // Fall back to the last-known resolved name (e.g. on throttling)
        // instead of dropping straight to the raw agent ID.
        return {
          ...agent,
          name: agentNameCache.get(cacheKey) || agent.username || agent.id
        };
      }
    });

    return agentsWithNames;
  } catch (error) {
    console.error('Error getting agent data:', error);
    return [];
  }
}

// Get current queue metrics
async function getQueueMetrics(client, instanceId, queueIds) {
  try {
    if (queueIds.length === 0) {
      return [];
    }

    const command = new GetCurrentMetricDataCommand({
      InstanceId: instanceId,
      Filters: {
        Queues: queueIds,
        Channels: ['VOICE']
      },
      Groupings: ['QUEUE'],  // Group by queue to get Dimensions.Queue in response
      CurrentMetrics: [
        { Name: 'AGENTS_ONLINE', Unit: 'COUNT' },
        { Name: 'AGENTS_AVAILABLE', Unit: 'COUNT' },
        { Name: 'AGENTS_ON_CALL', Unit: 'COUNT' },
        { Name: 'AGENTS_STAFFED', Unit: 'COUNT' },
        { Name: 'AGENTS_AFTER_CONTACT_WORK', Unit: 'COUNT' },
        { Name: 'AGENTS_NON_PRODUCTIVE', Unit: 'COUNT' },
        { Name: 'CONTACTS_IN_QUEUE', Unit: 'COUNT' },
        { Name: 'OLDEST_CONTACT_AGE', Unit: 'SECONDS' },
        { Name: 'CONTACTS_SCHEDULED', Unit: 'COUNT' }
      ],
      MaxResults: 100
    });

    const response = await client.send(command);
    
    
    const metrics = (response.MetricResults || []).map(result => {
      const queueInfo = result.Dimensions?.Queue;
      const collections = result.Collections || [];
      

      const metricMap = {};
      collections.forEach(collection => {
        const metricName = collection.Metric?.Name;
        const value = collection.Value;
        if (metricName && value !== undefined) {
          metricMap[metricName] = value;
        }
      });

      return {
        queueId: queueInfo?.Id,
        queueArn: queueInfo?.Arn,
        name: queueInfo?.Name || 'Unknown Queue',
        inQueue: metricMap['CONTACTS_IN_QUEUE'] || 0,
        available: metricMap['AGENTS_AVAILABLE'] || 0,
        onCall: metricMap['AGENTS_ON_CALL'] || 0,
        staffed: metricMap['AGENTS_STAFFED'] || 0,
        afterCallWork: metricMap['AGENTS_AFTER_CONTACT_WORK'] || 0,
        online: metricMap['AGENTS_ONLINE'] || 0,
        longestWait: metricMap['OLDEST_CONTACT_AGE'] || 0,
        scheduled: metricMap['CONTACTS_SCHEDULED'] || 0
      };
    });

    return metrics;
  } catch (error) {
    console.error('Error getting queue metrics:', error);
    return [];
  }
}

// Get historical metrics for today (call statistics and service level)
async function getHistoricalMetrics(client, instanceId, region, queueIds, timezone, threshold = 30) {
  try {
    if (queueIds.length === 0) {
      return {
        callStats: { totalCalls: 0, answered: 0, abandoned: 0, avgWaitTime: 0, inQueue: 0 },
        serviceLevel: { percentage: 0, target: 80, threshold: threshold }
      };
    }

    // Get current time
    const now = new Date();
    
    // Format current time in target timezone to get the date components
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    
    const parts = formatter.formatToParts(now);
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    
    // Create ISO string for start of day in target timezone
    const startOfDayStr = `${year}-${month}-${day}T00:00:00`;
    
    // Parse as if it's in the target timezone and get UTC equivalent
    // This is a workaround - we format a known UTC time in the target timezone,
    // calculate the offset, then apply it
    const testDate = new Date('2000-01-01T12:00:00Z');
    const testInTz = new Date(testDate.toLocaleString('en-US', { timeZone: timezone }));
    const offset = testInTz.getTime() - testDate.getTime();
    
    // Apply offset to our start of day
    const localStart = new Date(`${year}-${month}-${day}T00:00:00`);
    const startTime = new Date(localStart.getTime() - offset);
    const endTime = now; // End is now


    const command = new GetMetricDataV2Command({
      ResourceArn: `arn:aws:connect:${region}:${accountId}:instance/${instanceId}`,
      StartTime: startTime,
      EndTime: endTime,
      Filters: [
        {
          FilterKey: 'QUEUE',
          FilterValues: queueIds
        }
      ],
      Metrics: [
        { Name: 'CONTACTS_HANDLED' },
        { Name: 'CONTACTS_ABANDONED' },
        { Name: 'AVG_QUEUE_ANSWER_TIME' },
        { Name: 'SERVICE_LEVEL', Threshold: [{ Comparison: 'LT', ThresholdValue: threshold }] },
        { Name: 'CONTACTS_QUEUED' }
      ]
    });

    const response = await client.send(command);
    
    let totalHandled = 0;
    let totalAbandoned = 0;
    let totalQueued = 0;
    let avgWaitTime = 0;
    let serviceLevelSum = 0;
    let serviceLevelCount = 0;

    (response.MetricResults || []).forEach(result => {
      (result.Collections || []).forEach(collection => {
        const metricName = collection.Metric?.Name;
        const value = collection.Value || 0;
        
        switch (metricName) {
          case 'CONTACTS_HANDLED':
            totalHandled += value;
            break;
          case 'CONTACTS_ABANDONED':
            totalAbandoned += value;
            break;
          case 'AVG_QUEUE_ANSWER_TIME':
            avgWaitTime = Math.max(avgWaitTime, value);
            break;
          case 'SERVICE_LEVEL':
            serviceLevelSum += value;
            serviceLevelCount++;
            break;
          case 'CONTACTS_QUEUED':
            totalQueued += value;
            break;
        }
      });
    });

    const avgServiceLevel = serviceLevelCount > 0 ? Math.round(serviceLevelSum / serviceLevelCount) : 0;

    return {
      callStats: {
        totalCalls: totalHandled + totalAbandoned,
        answered: totalHandled,
        abandoned: totalAbandoned,
        avgWaitTime: Math.round(avgWaitTime),
        inQueue: totalQueued
      },
      serviceLevel: {
        percentage: avgServiceLevel,
        target: 80,
        threshold: threshold
      }
    };
  } catch (error) {
    console.error('Error getting historical metrics:', error);
    return {
      callStats: { totalCalls: 0, answered: 0, abandoned: 0, avgWaitTime: 0, inQueue: 0 },
      serviceLevel: { percentage: 0, target: 80, threshold: threshold }
    };
  }
}

// Get per-queue AHT/abandoned/queued for today, grouped by queue - used by Queue Stat tiles
async function getQueueHistoricalStats(client, instanceId, region, queueIds, timezone) {
  try {
    if (queueIds.length === 0) return {};

    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour12: false
    });
    const parts = formatter.formatToParts(now);
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    const testDate = new Date('2000-01-01T12:00:00Z');
    const testInTz = new Date(testDate.toLocaleString('en-US', { timeZone: timezone }));
    const offset = testInTz.getTime() - testDate.getTime();
    const localStart = new Date(`${year}-${month}-${day}T00:00:00`);
    const startTime = new Date(localStart.getTime() - offset);

    const command = new GetMetricDataV2Command({
      ResourceArn: `arn:aws:connect:${region}:${accountId}:instance/${instanceId}`,
      StartTime: startTime,
      EndTime: now,
      Filters: [{ FilterKey: 'QUEUE', FilterValues: queueIds }],
      Groupings: ['QUEUE'],
      Metrics: [
        { Name: 'AVG_HANDLE_TIME' },
        { Name: 'CONTACTS_ABANDONED' },
        { Name: 'CONTACTS_QUEUED' }
      ]
    });
    const response = await client.send(command);

    const statsByQueue = {};
    (response.MetricResults || []).forEach(result => {
      const queueId = result.Dimensions?.Queue?.Id;
      if (!queueId) return;
      const stats = { aht: 0, abandoned: 0, queued: 0 };
      (result.Collections || []).forEach(c => {
        const name = c.Metric?.Name;
        const val = c.Value || 0;
        if (name === 'AVG_HANDLE_TIME') stats.aht = Math.round(val);
        else if (name === 'CONTACTS_ABANDONED') stats.abandoned = val;
        else if (name === 'CONTACTS_QUEUED') stats.queued = val;
      });
      stats.abandonRate = stats.queued > 0 ? Math.round((stats.abandoned / stats.queued) * 100) : 0;
      statsByQueue[queueId] = stats;
    });
    return statsByQueue;
  } catch (error) {
    console.error('Error getting queue historical stats:', error);
    return {};
  }
}

// ===== Wallboard =====

// Get unique agent counts via GetCurrentUserData (avoids double-counting agents in multiple queues)
async function getUniqueAgentCounts(client, instanceId, queueIds) {
  try {
    const command = new GetCurrentUserDataCommand({
      InstanceId: instanceId,
      Filters: { Queues: queueIds },
      MaxResults: 100
    });
    const response = await client.send(command);

    let available = 0, onCall = 0, afterCallWork = 0, online = 0;

    for (const userData of (response.UserDataList || [])) {
      const statusName = userData.Status?.StatusName || userData.Status?.Name || '';
      if (statusName === 'Offline' || statusName === 'LoggedOut') continue;

      online++;

      const contacts = userData.Contacts || [];
      if (contacts.length > 0) {
        const state = contacts[0].AgentContactState || contacts[0].ContactState;
        if (state === 'CONNECTED' || state === 'CONNECTED_ONHOLD') {
          onCall++;
        } else if (state === 'ENDED') {
          afterCallWork++;
        }
      } else if (statusName === 'Available') {
        available++;
      }
    }

    return { available, onCall, afterCallWork, online };
  } catch (error) {
    console.error('Error getting unique agent counts:', error);
    return { available: 0, onCall: 0, afterCallWork: 0, online: 0 };
  }
}

async function handleGetWallboardData(client, instanceId, region, queueIds, timezone) {
  try {
    if (queueIds.length === 0) {
      return { statusCode: 200, headers, body: JSON.stringify({
        available: 0, online: 0, inQueue: 0, onCall: 0, oldestWait: 0,
        afterCallWork: 0, aht: 0, asa: 0, abandoned: 0, totalContacts: 0, abandonRate: 0
      }) };
    }

    const [queueMetrics, agentCounts, historical] = await Promise.all([
      getQueueMetrics(client, instanceId, queueIds),
      getUniqueAgentCounts(client, instanceId, queueIds),
      getWallboardHistorical(client, instanceId, region, queueIds, timezone)
    ]);

    // inQueue and oldestWait are contact-based (per queue) — sum/max is correct
    const inQueue = queueMetrics.reduce((acc, q) => acc + (q.inQueue || 0), 0);
    const oldestWait = queueMetrics.reduce((acc, q) => Math.max(acc, q.longestWait || 0), 0);

    const totalContacts = historical.totalContacts;
    return {
      statusCode: 200, headers,
      body: JSON.stringify({
        available: agentCounts.available,
        online: agentCounts.online,
        onCall: agentCounts.onCall,
        afterCallWork: agentCounts.afterCallWork,
        inQueue,
        oldestWait,
        aht: historical.aht,
        asa: historical.asa,
        abandoned: historical.abandoned,
        totalContacts,
        abandonRate: totalContacts > 0 ? Math.round((historical.abandoned / totalContacts) * 100) : 0
      })
    };
  } catch (error) {
    console.error('Error getting wallboard data:', error);
    return { statusCode: 500, headers, body: JSON.stringify({ error: error.message }) };
  }
}

async function getWallboardHistorical(client, instanceId, region, queueIds, timezone) {
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour12: false
    });
    const parts = formatter.formatToParts(now);
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    const testDate = new Date('2000-01-01T12:00:00Z');
    const testInTz = new Date(testDate.toLocaleString('en-US', { timeZone: timezone }));
    const offset = testInTz.getTime() - testDate.getTime();
    const localStart = new Date(`${year}-${month}-${day}T00:00:00`);
    const startTime = new Date(localStart.getTime() - offset);

    const command = new GetMetricDataV2Command({
      ResourceArn: `arn:aws:connect:${region}:${accountId}:instance/${instanceId}`,
      StartTime: startTime,
      EndTime: now,
      Filters: [{ FilterKey: 'QUEUE', FilterValues: queueIds }],
      Metrics: [
        { Name: 'AVG_HANDLE_TIME' },
        { Name: 'AVG_QUEUE_ANSWER_TIME' },
        { Name: 'CONTACTS_ABANDONED' },
        { Name: 'CONTACTS_QUEUED' }
      ]
    });
    const response = await client.send(command);
    let aht = 0, asa = 0, abandoned = 0, totalContacts = 0;
    (response.MetricResults || []).forEach(result => {
      (result.Collections || []).forEach(c => {
        const name = c.Metric?.Name;
        const val = c.Value || 0;
        if (name === 'AVG_HANDLE_TIME') aht = Math.max(aht, val);
        else if (name === 'AVG_QUEUE_ANSWER_TIME') asa = Math.max(asa, val);
        else if (name === 'CONTACTS_ABANDONED') abandoned += val;
        else if (name === 'CONTACTS_QUEUED') totalContacts += val;
      });
    });
    return { aht: Math.round(aht), asa: Math.round(asa), abandoned, totalContacts };
  } catch (error) {
    console.error('Error getting wallboard historical:', error);
    return { aht: 0, asa: 0, abandoned: 0, totalContacts: 0 };
  }
}

// ===== Call Volume Chart =====

// Handle getAgentPerformance action - per-agent historical metrics for today
async function handleGetAgentPerformance(client, instanceId, region, queueIds, timezone) {
  try {
    if (queueIds.length === 0) {
      return { statusCode: 200, headers, body: JSON.stringify({ agents: [] }) };
    }

    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour12: false
    });
    const parts = formatter.formatToParts(now);
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;

    const testDate = new Date('2000-01-01T12:00:00Z');
    const testInTz = new Date(testDate.toLocaleString('en-US', { timeZone: timezone }));
    const offset = testInTz.getTime() - testDate.getTime();
    const localStart = new Date(`${year}-${month}-${day}T00:00:00`);
    const startTime = new Date(localStart.getTime() - offset);

    const resourceArn = `arn:aws:connect:${region}:${accountId}:instance/${instanceId}`;

    const command = new GetMetricDataV2Command({
      ResourceArn: resourceArn,
      StartTime: startTime,
      EndTime: now,
      Filters: [
        { FilterKey: 'QUEUE', FilterValues: queueIds }
      ],
      Groupings: ['AGENT'],
      Metrics: [
        { Name: 'CONTACTS_HANDLED' },
        { Name: 'AVG_HANDLE_TIME' },
        { Name: 'AVG_AFTER_CONTACT_WORK_TIME' },
        { Name: 'CONTACTS_TRANSFERRED_OUT' },
        { Name: 'AGENT_NON_RESPONSE' }
      ]
    });

    const response = await client.send(command);

    // Build per-agent map — Dimensions.AGENT is a plain string (agent ID)
    const agentMap = {};
    (response.MetricResults || []).forEach(result => {
      const agentId = result.Dimensions?.AGENT;
      if (!agentId) return;
      if (!agentMap[agentId]) {
        agentMap[agentId] = { id: agentId, handled: 0, avgHandleTime: 0, avgAcw: 0, transferred: 0, missed: 0 };
      }
      (result.Collections || []).forEach(c => {
        const name = c.Metric?.Name;
        const val = c.Value || 0;
        if (name === 'CONTACTS_HANDLED') agentMap[agentId].handled += val;
        else if (name === 'AVG_HANDLE_TIME') agentMap[agentId].avgHandleTime = val;
        else if (name === 'AVG_AFTER_CONTACT_WORK_TIME') agentMap[agentId].avgAcw = val;
        else if (name === 'CONTACTS_TRANSFERRED_OUT') agentMap[agentId].transferred += val;
        else if (name === 'AGENT_NON_RESPONSE') agentMap[agentId].missed += val;
      });
    });

    // Resolve agent names
    const agentEntries = Object.values(agentMap).filter(a => a.handled > 0 || a.transferred > 0 || a.missed > 0);
    const agents = await Promise.all(agentEntries.map(async (agent) => {
      try {
        const desc = await client.send(new DescribeUserCommand({ InstanceId: instanceId, UserId: agent.id }));
        const first = desc.User?.IdentityInfo?.FirstName || '';
        const last = desc.User?.IdentityInfo?.LastName || '';
        agent.username = desc.User?.Username || agent.id;
        agent.name = `${first} ${last}`.trim() || agent.username;
      } catch {
        agent.name = agent.id;
        agent.username = agent.id;
      }
      return agent;
    }));

    // Sort by handled descending
    agents.sort((a, b) => b.handled - a.handled);

    return { statusCode: 200, headers, body: JSON.stringify({ agents }) };
  } catch (error) {
    console.error('Error getting agent performance:', error);
    return { statusCode: 500, headers, body: JSON.stringify({ error: error.message }) };
  }
}

// Handle getCallVolumeChart action
async function handleGetCallVolumeChart(client, instanceId, region, queueIds, timeRange, timezone) {
  try {
    if (queueIds.length === 0) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ dataPoints: [] })
      };
    }

    const { startTime, endTime } = calculateChartTimeRange(timeRange, timezone);
    const resourceArn = `arn:aws:connect:${region}:${accountId}:instance/${instanceId}`;


    // Build time windows (hourly for 'today', daily for other ranges)
    const isHourly = timeRange === 'today';
    const windows = [];
    const cursor = new Date(startTime);
    if (isHourly) {
      while (cursor < endTime) {
        const windowStart = new Date(cursor);
        cursor.setTime(cursor.getTime() + 3600000); // +1 hour
        const windowEnd = new Date(Math.min(cursor.getTime(), endTime.getTime()));
        if (windowEnd.getTime() - windowStart.getTime() >= 1000) {
          windows.push({ start: windowStart, end: windowEnd });
        }
      }
    } else {
      while (cursor < endTime) {
        const dayStart = new Date(cursor);
        const dayEnd = new Date(cursor);
        dayEnd.setUTCHours(23, 59, 59, 999);
        if (dayEnd > endTime) dayEnd.setTime(endTime.getTime());
        if (dayEnd.getTime() - dayStart.getTime() >= 1000) {
          windows.push({ start: dayStart, end: dayEnd });
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        cursor.setUTCHours(0, 0, 0, 0);
      }
    }


    // Fetch metrics for each window in parallel
    const windowResults = await Promise.all(windows.map(async (window) => {
      const ts = isHourly ? window.start.toISOString() : window.start.toISOString().split('T')[0] + 'T12:00:00.000Z';
      try {
        const command = new GetMetricDataV2Command({
          ResourceArn: resourceArn,
          StartTime: window.start,
          EndTime: window.end,
          Filters: [
            { FilterKey: 'QUEUE', FilterValues: queueIds }
          ],
          Metrics: [
            { Name: 'CONTACTS_HANDLED' },
            { Name: 'CONTACTS_ABANDONED' },
            { Name: 'CONTACTS_QUEUED' }
          ]
        });
        const response = await client.send(command);

        let handled = 0, abandoned = 0, queued = 0;
        (response.MetricResults || []).forEach(result => {
          (result.Collections || []).forEach(collection => {
            const name = collection.Metric?.Name;
            const val = collection.Value || 0;
            if (name === 'CONTACTS_HANDLED') handled += val;
            if (name === 'CONTACTS_ABANDONED') abandoned += val;
            if (name === 'CONTACTS_QUEUED') queued += val;
          });
        });

        return {
          timestamp: ts,
          inbound: queued,
          outbound: 0,
          abandoned: abandoned
        };
      } catch (err) {
        console.warn(`Failed to get metrics for ${ts}:`, err.message);
        return { timestamp: ts, inbound: 0, outbound: 0, abandoned: 0 };
      }
    }));

    // Try to get outbound counts (separate call - may not be supported)
    try {
      const outboundResults = await Promise.all(windows.map(async (window, idx) => {
        try {
          const command = new GetMetricDataV2Command({
            ResourceArn: resourceArn,
            StartTime: window.start,
            EndTime: window.end,
            Filters: [
              { FilterKey: 'QUEUE', FilterValues: queueIds },
              { FilterKey: 'INITIATION_METHOD', FilterValues: ['OUTBOUND'] }
            ],
            Metrics: [
              { Name: 'CONTACTS_HANDLED' }
            ]
          });
          const response = await client.send(command);

          let outbound = 0;
          (response.MetricResults || []).forEach(result => {
            (result.Collections || []).forEach(collection => {
              outbound += collection.Value || 0;
            });
          });
          return outbound;
        } catch {
          return 0;
        }
      }));

      outboundResults.forEach((outbound, idx) => {
        windowResults[idx].outbound = outbound;
      });
    } catch (outErr) {
      console.warn('Outbound metrics not available:', outErr.message);
    }

    // Sort by timestamp
    const dataPoints = windowResults.sort((a, b) =>
      new Date(a.timestamp) - new Date(b.timestamp)
    );


    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ dataPoints, granularity: isHourly ? 'hourly' : 'daily' })
    };
  } catch (error) {
    console.error('Error getting call volume chart:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Failed to get call volume data', message: error.message })
    };
  }
}

// Calculate time range for chart based on timeRange parameter
function calculateChartTimeRange(timeRange, timezone) {
  const now = new Date();

  // Get timezone offset
  const testDate = new Date('2000-01-01T12:00:00Z');
  const testInTz = new Date(testDate.toLocaleString('en-US', { timeZone: timezone }));
  const offset = testInTz.getTime() - testDate.getTime();

  // Get current date components in target timezone
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour12: false
  });
  const parts = formatter.formatToParts(now);
  const year = parseInt(parts.find(p => p.type === 'year').value);
  const month = parseInt(parts.find(p => p.type === 'month').value);
  const day = parseInt(parts.find(p => p.type === 'day').value);

  let startTime, endTime;

  // Get day of week for the current date in target timezone
  const todayLocal = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00`);
  const dayOfWeek = todayLocal.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat

  switch (timeRange) {
    case 'today': {
      const todayStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00`;
      startTime = new Date(new Date(todayStr).getTime() - offset);
      endTime = now;
      break;
    }
    case 'currentWeek': {
      const daysToMonday = (dayOfWeek + 6) % 7;
      const monday = new Date(todayLocal);
      monday.setDate(monday.getDate() - daysToMonday);
      const mondayStr = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}T00:00:00`;
      startTime = new Date(new Date(mondayStr).getTime() - offset);
      endTime = now;
      break;
    }
    case 'lastWeek': {
      const daysToMonday = (dayOfWeek + 6) % 7;
      const thisMonday = new Date(todayLocal);
      thisMonday.setDate(thisMonday.getDate() - daysToMonday);
      const lastMonday = new Date(thisMonday);
      lastMonday.setDate(lastMonday.getDate() - 7);
      const lastMondayStr = `${lastMonday.getFullYear()}-${String(lastMonday.getMonth() + 1).padStart(2, '0')}-${String(lastMonday.getDate()).padStart(2, '0')}T00:00:00`;
      const thisMondayStr = `${thisMonday.getFullYear()}-${String(thisMonday.getMonth() + 1).padStart(2, '0')}-${String(thisMonday.getDate()).padStart(2, '0')}T00:00:00`;
      startTime = new Date(new Date(lastMondayStr).getTime() - offset);
      endTime = new Date(new Date(thisMondayStr).getTime() - offset);
      break;
    }
    case 'currentMonth': {
      const firstOfMonthStr = `${year}-${String(month).padStart(2, '0')}-01T00:00:00`;
      startTime = new Date(new Date(firstOfMonthStr).getTime() - offset);
      endTime = now;
      break;
    }
    case 'lastMonth': {
      const lastMonth = month === 1 ? 12 : month - 1;
      const lastMonthYear = month === 1 ? year - 1 : year;
      const firstOfLastMonthStr = `${lastMonthYear}-${String(lastMonth).padStart(2, '0')}-01T00:00:00`;
      const firstOfThisMonthStr = `${year}-${String(month).padStart(2, '0')}-01T00:00:00`;
      startTime = new Date(new Date(firstOfLastMonthStr).getTime() - offset);
      endTime = new Date(new Date(firstOfThisMonthStr).getTime() - offset);
      break;
    }
    default:
      return calculateChartTimeRange('currentWeek', timezone);
  }

  return { startTime, endTime };
}
