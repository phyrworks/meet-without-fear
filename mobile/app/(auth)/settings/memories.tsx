/**
 * Memories Settings Screen
 *
 * Allows users to view, request edits, and delete their "Things to Remember" memories.
 * Users can add new memories via a plus button, and request AI-assisted edits.
 * Direct editing is not allowed - all changes go through AI validation.
 */

import { useState, useCallback, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  TextInput,
  Modal,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
} from 'react-native';
import { Stack } from 'expo-router';
import { Plus, Trash2, X, Star, Check, MessageSquare } from 'lucide-react-native';
import ReanimatedSwipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import type { SharedValue } from 'react-native-reanimated';
import { designFonts, spacing, radius, useAppAppearance } from '@/src/theme';
import { SwipeActionScale } from '@/src/components/SwipeActionScale';
import {
  useMemories,
  useDeleteMemory,
  useFormatMemory,
  useConfirmMemory,
  useUpdateMemoryAI,
  useConfirmMemoryUpdate,
} from '@/src/hooks/useMemories';
import type { UserMemoryDTO, MemoryCategory, FormattedMemorySuggestion, UpdateMemoryAIResponse } from '@meet-without-fear/shared';

// ============================================================================
// Category Labels
// ============================================================================

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  AI_NAME: 'AI Name',
  LANGUAGE: 'Language',
  COMMUNICATION: 'Communication Style',
  PERSONAL_INFO: 'Personal Info',
  RELATIONSHIP: 'Relationship',
  PREFERENCE: 'Preference',
};

type AppPalette = ReturnType<typeof useAppAppearance>['palette'];
type MemoriesStyles = ReturnType<typeof makeStyles>;

// ============================================================================
// Memory Item Component
// ============================================================================

interface MemoryItemProps {
  memory: UserMemoryDTO;
  onRequestEdit: (memory: UserMemoryDTO) => void;
  onDelete: (memory: UserMemoryDTO) => void;
  swipeableRef: (ref: SwipeableMethods | null) => void;
  palette: AppPalette;
  styles: MemoriesStyles;
}

function MemoryItem({ memory, onRequestEdit, onDelete, swipeableRef, palette, styles }: MemoryItemProps) {
  const renderRightActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      return (
        <TouchableOpacity
          style={styles.deleteAction}
          onPress={() => onDelete(memory)}
          accessibilityRole="button"
          accessibilityLabel="Delete memory"
        >
          <SwipeActionScale translation={translation}>
            <Trash2 color="#FFFFFF" size={24} />
          </SwipeActionScale>
          <SwipeActionScale translation={translation}>
            <Text style={styles.deleteActionText}>Delete</Text>
          </SwipeActionScale>
        </TouchableOpacity>
      );
    },
    [memory, onDelete]
  );

  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      renderRightActions={renderRightActions}
      overshootRight={false}
      rightThreshold={40}
    >
      <TouchableOpacity
        style={styles.memoryItem}
        onPress={() => onRequestEdit(memory)}
        activeOpacity={0.7}
      >
        <View style={styles.memoryContent}>
          <Text style={styles.memoryText}>{memory.content}</Text>
          <Text style={styles.memoryCategoryLabel}>
            {CATEGORY_LABELS[memory.category]}
          </Text>
        </View>
        <MessageSquare color={palette.textMuted} size={18} />
      </TouchableOpacity>
    </ReanimatedSwipeable>
  );
}

// ============================================================================
// Create Memory Modal
// ============================================================================

interface CreateModalProps {
  visible: boolean;
  onClose: () => void;
  palette: AppPalette;
  styles: MemoriesStyles;
}

function CreateMemoryModal({ visible, onClose, palette, styles }: CreateModalProps) {
  const [input, setInput] = useState('');
  const [suggestion, setSuggestion] = useState<FormattedMemorySuggestion | null>(null);
  const [error, setError] = useState<string | null>(null);

  const formatMemory = useFormatMemory();
  const confirmMemory = useConfirmMemory();

  const handleFormat = async () => {
    if (!input.trim()) return;
    setError(null);
    setSuggestion(null);

    try {
      const result = await formatMemory.mutateAsync({ userInput: input.trim() });
      if (result.valid && result.suggestion) {
        setSuggestion(result.suggestion);
      } else {
        setError(result.rejectionReason || 'Unable to create this memory.');
      }
    } catch (err) {
      console.error('Format memory failed:', err);
      setError('Something went wrong. Please try again.');
    }
  };

  const handleConfirm = async () => {
    if (!suggestion) return;

    try {
      await confirmMemory.mutateAsync({
        content: suggestion.content,
        category: suggestion.category,
      });
      handleClose();
    } catch (err) {
      console.error('Confirm memory failed:', err);
      setError('Failed to save memory. Please try again.');
    }
  };

  const handleClose = () => {
    setInput('');
    setSuggestion(null);
    setError(null);
    onClose();
  };

  const isProcessing = formatMemory.isPending || confirmMemory.isPending;

  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={handleClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.modalOverlay}
      >
        <View style={styles.modalContainer}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Add Memory</Text>
            <TouchableOpacity onPress={handleClose} style={styles.modalCloseButton}>
              <X color={palette.textMuted} size={24} />
            </TouchableOpacity>
          </View>

          <Text style={styles.modalDescription}>
            Tell me what you'd like me to remember. I'll format it appropriately.
          </Text>

          <TextInput
            style={styles.modalInput}
            value={input}
            onChangeText={(text) => {
              setInput(text);
              setSuggestion(null);
              setError(null);
            }}
            placeholder="e.g., Talk to me like a surfer would"
            placeholderTextColor={palette.textFaint}
            multiline
            autoFocus
            editable={!isProcessing}
          />

          {error && (
            <View style={styles.errorContainer}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          {suggestion && (
            <View style={styles.suggestionContainer}>
              <Text style={styles.suggestionLabel}>I'll remember:</Text>
              <Text style={styles.suggestionContent}>"{suggestion.content}"</Text>
              <Text style={styles.suggestionCategory}>
                Category: {CATEGORY_LABELS[suggestion.category]}
              </Text>
              {suggestion.reasoning && (
                <Text style={styles.suggestionReasoning}>{suggestion.reasoning}</Text>
              )}
            </View>
          )}

          <View style={styles.modalButtons}>
            {!suggestion ? (
              <>
                <TouchableOpacity
                  style={styles.modalCancelButton}
                  onPress={handleClose}
                  disabled={isProcessing}
                >
                  <Text style={styles.modalCancelButtonText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.modalSaveButton,
                    (!input.trim() || isProcessing) && styles.modalSaveButtonDisabled,
                  ]}
                  onPress={handleFormat}
                  disabled={!input.trim() || isProcessing}
                >
                  {formatMemory.isPending ? (
                    <ActivityIndicator color={palette.bg} size="small" />
                  ) : (
                    <Text style={styles.modalSaveButtonText}>Preview</Text>
                  )}
                </TouchableOpacity>
              </>
            ) : (
              <>
                <TouchableOpacity
                  style={styles.modalCancelButton}
                  onPress={() => {
                    setSuggestion(null);
                    setError(null);
                  }}
                  disabled={isProcessing}
                >
                  <Text style={styles.modalCancelButtonText}>Change</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.modalSaveButton, isProcessing && styles.modalSaveButtonDisabled]}
                  onPress={handleConfirm}
                  disabled={isProcessing}
                >
                  {confirmMemory.isPending ? (
                    <ActivityIndicator color={palette.bg} size="small" />
                  ) : (
                    <>
                      <Check color={palette.bg} size={18} />
                      <Text style={styles.modalSaveButtonText}>Save</Text>
                    </>
                  )}
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

// ============================================================================
// Edit Memory Modal (AI-assisted)
// ============================================================================

interface EditModalProps {
  visible: boolean;
  memory: UserMemoryDTO | null;
  onClose: () => void;
  palette: AppPalette;
  styles: MemoriesStyles;
}

function EditMemoryModal({ visible, memory, onClose, palette, styles }: EditModalProps) {
  const [changeRequest, setChangeRequest] = useState('');
  const [suggestion, setSuggestion] = useState<UpdateMemoryAIResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const updateMemoryAI = useUpdateMemoryAI();
  const confirmMemoryUpdate = useConfirmMemoryUpdate();

  const handleRequestUpdate = async () => {
    if (!memory || !changeRequest.trim()) return;
    setError(null);
    setSuggestion(null);

    try {
      const result = await updateMemoryAI.mutateAsync({
        memoryId: memory.id,
        changeRequest: changeRequest.trim(),
      });
      if (result.valid && result.updatedContent) {
        setSuggestion(result);
      } else {
        setError(result.rejectionReason || 'Unable to make this change.');
      }
    } catch (err) {
      console.error('Update memory AI failed:', err);
      setError('Something went wrong. Please try again.');
    }
  };

  const handleConfirmUpdate = async () => {
    if (!memory || !suggestion?.updatedContent) return;

    try {
      await confirmMemoryUpdate.mutateAsync({
        memoryId: memory.id,
        content: suggestion.updatedContent,
        category: suggestion.updatedCategory || memory.category,
      });
      handleClose();
    } catch (err) {
      console.error('Confirm memory update failed:', err);
      setError('Failed to save changes. Please try again.');
    }
  };

  const handleClose = () => {
    setChangeRequest('');
    setSuggestion(null);
    setError(null);
    onClose();
  };

  const isProcessing = updateMemoryAI.isPending || confirmMemoryUpdate.isPending;

  if (!memory) return null;

  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={handleClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.modalOverlay}
      >
        <View style={styles.modalContainer}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Edit Memory</Text>
            <TouchableOpacity onPress={handleClose} style={styles.modalCloseButton}>
              <X color={palette.textMuted} size={24} />
            </TouchableOpacity>
          </View>

          <View style={styles.currentMemoryContainer}>
            <Text style={styles.currentMemoryLabel}>Current memory:</Text>
            <Text style={styles.currentMemoryContent}>"{memory.content}"</Text>
            <Text style={styles.memoryCategoryLabel}>
              {CATEGORY_LABELS[memory.category]}
            </Text>
          </View>

          <Text style={styles.modalDescription}>
            How would you like to change this?
          </Text>

          <TextInput
            style={styles.modalInput}
            value={changeRequest}
            onChangeText={(text) => {
              setChangeRequest(text);
              setSuggestion(null);
              setError(null);
            }}
            placeholder="e.g., Make it more casual"
            placeholderTextColor={palette.textFaint}
            multiline
            editable={!isProcessing}
          />

          {error && (
            <View style={styles.errorContainer}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          {suggestion && suggestion.updatedContent && (
            <View style={styles.suggestionContainer}>
              <Text style={styles.suggestionLabel}>Updated to:</Text>
              <Text style={styles.suggestionContent}>"{suggestion.updatedContent}"</Text>
              {suggestion.changesSummary && (
                <Text style={styles.suggestionReasoning}>{suggestion.changesSummary}</Text>
              )}
            </View>
          )}

          <View style={styles.modalButtons}>
            {!suggestion ? (
              <>
                <TouchableOpacity
                  style={styles.modalCancelButton}
                  onPress={handleClose}
                  disabled={isProcessing}
                >
                  <Text style={styles.modalCancelButtonText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.modalSaveButton,
                    (!changeRequest.trim() || isProcessing) && styles.modalSaveButtonDisabled,
                  ]}
                  onPress={handleRequestUpdate}
                  disabled={!changeRequest.trim() || isProcessing}
                >
                  {updateMemoryAI.isPending ? (
                    <ActivityIndicator color={palette.bg} size="small" />
                  ) : (
                    <Text style={styles.modalSaveButtonText}>Preview</Text>
                  )}
                </TouchableOpacity>
              </>
            ) : (
              <>
                <TouchableOpacity
                  style={styles.modalCancelButton}
                  onPress={() => {
                    setSuggestion(null);
                    setError(null);
                  }}
                  disabled={isProcessing}
                >
                  <Text style={styles.modalCancelButtonText}>Change</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.modalSaveButton, isProcessing && styles.modalSaveButtonDisabled]}
                  onPress={handleConfirmUpdate}
                  disabled={isProcessing}
                >
                  {confirmMemoryUpdate.isPending ? (
                    <ActivityIndicator color={palette.bg} size="small" />
                  ) : (
                    <>
                      <Check color={palette.bg} size={18} />
                      <Text style={styles.modalSaveButtonText}>Save</Text>
                    </>
                  )}
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

// ============================================================================
// Main Screen Component
// ============================================================================

export default function MemoriesScreen() {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  const { data: memories, isLoading, refetch, isRefetching } = useMemories();
  const deleteMemory = useDeleteMemory();

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingMemory, setEditingMemory] = useState<UserMemoryDTO | null>(null);
  const swipeableRefs = useRef<Map<string, SwipeableMethods>>(new Map());

  // All memories are global now
  const allMemories = memories?.memories ?? [];

  const handleRequestEdit = useCallback((memory: UserMemoryDTO) => {
    setEditingMemory(memory);
  }, []);

  const handleDelete = useCallback(
    (memory: UserMemoryDTO) => {
      // Close the swipeable
      swipeableRefs.current.get(memory.id)?.close();

      Alert.alert(
        'Delete Memory',
        `Are you sure you want to delete this memory?\n\n"${memory.content}"`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: async () => {
              try {
                await deleteMemory.mutateAsync(memory.id);
              } catch (error) {
                console.error('Failed to delete memory:', error);
                Alert.alert('Error', 'Failed to delete memory. Please try again.');
              }
            },
          },
        ]
      );
    },
    [deleteMemory]
  );

  const hasAnyMemories = allMemories.length > 0;

  // Render loading state
  if (isLoading) {
    return (
      <>
        <Stack.Screen
          options={{
            title: 'Things to Remember',
            headerShown: true,
            headerBackTitle: 'Back',
            headerStyle: {
              backgroundColor: palette.bg,
            },
            headerTintColor: palette.text,
            headerTitleStyle: {
              fontWeight: '600',
              color: palette.text,
              fontFamily: designFonts.sans,
            },
          }}
        />
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={palette.accent} />
          <Text style={styles.loadingText}>Loading memories...</Text>
        </View>
      </>
    );
  }

  return (
    <>
      <Stack.Screen
        options={{
          title: 'Things to Remember',
          headerShown: true,
          headerBackTitle: 'Back',
          headerStyle: {
            backgroundColor: palette.bg,
          },
          headerTintColor: palette.text,
          headerTitleStyle: {
            fontWeight: '600',
            color: palette.text,
            fontFamily: designFonts.sans,
          },
        }}
      />

      <View style={styles.container}>
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={isRefetching}
              onRefresh={() => refetch()}
              tintColor={palette.accent}
            />
          }
        >
          {!hasAnyMemories ? (
            // Empty state
            <View style={styles.emptyState}>
              <Star color={palette.accent} size={48} />
              <Text style={styles.emptyTitle}>No Memories Yet</Text>
              <Text style={styles.emptyDescription}>
                Tap the + button to add things you'd like me to remember, like your
                preferred name, communication style, or important context.
              </Text>
            </View>
          ) : (
            <View style={styles.memoryList}>
              {allMemories.map((memory) => (
                <MemoryItem
                  key={memory.id}
                  memory={memory}
                  onRequestEdit={handleRequestEdit}
                  onDelete={handleDelete}
                  palette={palette}
                  styles={styles}
                  swipeableRef={(ref) => {
                    if (ref) {
                      swipeableRefs.current.set(memory.id, ref);
                    } else {
                      swipeableRefs.current.delete(memory.id);
                    }
                  }}
                />
              ))}
            </View>
          )}
        </ScrollView>

        {/* Floating Action Button */}
        <TouchableOpacity
          style={styles.fab}
          onPress={() => setShowCreateModal(true)}
          accessibilityRole="button"
          accessibilityLabel="Add new memory"
        >
          <Plus color={palette.bg} size={28} />
        </TouchableOpacity>
      </View>

      {/* Create Memory Modal */}
      <CreateMemoryModal
        visible={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        palette={palette}
        styles={styles}
      />

      {/* Edit Memory Modal */}
      <EditMemoryModal
        visible={editingMemory !== null}
        memory={editingMemory}
        onClose={() => setEditingMemory(null)}
        palette={palette}
        styles={styles}
      />
    </>
  );
}

// ============================================================================
// Styles
// ============================================================================

const makeStyles = (palette: AppPalette) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: palette.bg,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: spacing.lg,
    paddingBottom: 100, // Space for FAB
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: palette.bg,
    justifyContent: 'center',
    alignItems: 'center',
    gap: spacing.md,
  },
  loadingText: {
    color: palette.textMuted,
    fontSize: 16,
    fontFamily: designFonts.sans,
  },

  // Empty state
  emptyState: {
    alignItems: 'center',
    paddingVertical: spacing['3xl'],
    paddingHorizontal: spacing.xl,
    gap: spacing.lg,
  },
  emptyTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: palette.text,
    fontFamily: designFonts.sans,
  },
  emptyDescription: {
    fontSize: 16,
    color: palette.textMuted,
    textAlign: 'center',
    lineHeight: 24,
    fontFamily: designFonts.sans,
  },

  // Section
  section: {
    marginBottom: spacing['2xl'],
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: '600',
    color: palette.text,
    fontFamily: designFonts.sans,
  },
  sectionSubtitle: {
    fontSize: 13,
    color: palette.textMuted,
    marginBottom: spacing.md,
    marginLeft: 26,
    fontFamily: designFonts.sans,
  },
  memoryList: {
    gap: spacing.sm,
  },

  // Memory item
  memoryItem: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: palette.bgElev,
    borderRadius: radius.md,
    padding: spacing.lg,
    gap: spacing.md,
    borderWidth: 1,
    borderColor: palette.border,
  },
  memoryContent: {
    flex: 1,
    gap: spacing.xs,
  },
  memoryText: {
    fontSize: 16,
    color: palette.text,
    lineHeight: 22,
    fontFamily: designFonts.sans,
  },
  memoryCategoryLabel: {
    fontSize: 12,
    color: palette.textMuted,
    fontFamily: designFonts.sans,
  },

  // Delete action
  deleteAction: {
    backgroundColor: palette.danger,
    justifyContent: 'center',
    alignItems: 'center',
    width: 80,
    borderTopRightRadius: radius.md,
    borderBottomRightRadius: radius.md,
  },
  deleteActionText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 4,
  },

  // FAB
  fab: {
    position: 'absolute',
    bottom: 24,
    right: 24,
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: palette.accent,
    justifyContent: 'center',
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 8,
  },

  // Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: palette.scrim,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.xl,
  },
  modalContainer: {
    backgroundColor: palette.bgElev,
    borderRadius: radius.lg,
    padding: spacing.xl,
    width: '100%',
    maxWidth: 400,
    maxHeight: '80%',
    borderWidth: 1,
    borderColor: palette.border,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '600',
    color: palette.text,
    fontFamily: designFonts.sans,
  },
  modalCloseButton: {
    padding: spacing.xs,
  },
  modalDescription: {
    fontSize: 14,
    color: palette.textMuted,
    marginBottom: spacing.md,
    lineHeight: 20,
    fontFamily: designFonts.sans,
  },
  modalInput: {
    backgroundColor: palette.bgPane,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: palette.borderStrong,
    padding: spacing.md,
    fontSize: 16,
    color: palette.text,
    minHeight: 80,
    textAlignVertical: 'top',
    marginBottom: spacing.md,
    fontFamily: designFonts.sans,
  },

  // Current memory (in edit modal)
  currentMemoryContainer: {
    backgroundColor: palette.bgPane,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginBottom: spacing.lg,
    borderWidth: 1,
    borderColor: palette.border,
  },
  currentMemoryLabel: {
    fontSize: 12,
    color: palette.textMuted,
    marginBottom: spacing.xs,
    fontFamily: designFonts.sans,
  },
  currentMemoryContent: {
    fontSize: 15,
    color: palette.text,
    fontStyle: 'italic',
    lineHeight: 22,
    fontFamily: designFonts.sans,
  },

  // Error
  errorContainer: {
    backgroundColor: palette.dangerSoft,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  errorText: {
    fontSize: 14,
    color: palette.danger,
    textAlign: 'center',
    fontFamily: designFonts.sans,
  },

  // Suggestion preview
  suggestionContainer: {
    backgroundColor: palette.accentSoft,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: palette.borderStrong,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  suggestionLabel: {
    fontSize: 12,
    color: palette.accentText,
    fontWeight: '600',
    marginBottom: spacing.xs,
    fontFamily: designFonts.sans,
  },
  suggestionContent: {
    fontSize: 15,
    color: palette.text,
    fontStyle: 'italic',
    lineHeight: 22,
    fontFamily: designFonts.sans,
  },
  suggestionCategory: {
    fontSize: 12,
    color: palette.textMuted,
    marginTop: spacing.xs,
    fontFamily: designFonts.sans,
  },
  suggestionReasoning: {
    fontSize: 12,
    color: palette.textMuted,
    marginTop: spacing.sm,
    fontStyle: 'italic',
    fontFamily: designFonts.sans,
  },

  // Modal buttons
  modalButtons: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  modalCancelButton: {
    flex: 1,
    backgroundColor: palette.bgPane,
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: palette.border,
  },
  modalCancelButtonText: {
    fontSize: 16,
    color: palette.textMuted,
    fontWeight: '600',
    fontFamily: designFonts.sans,
  },
  modalSaveButton: {
    flex: 1,
    backgroundColor: palette.accent,
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  modalSaveButtonDisabled: {
    opacity: 0.5,
  },
  modalSaveButtonText: {
    fontSize: 16,
    color: palette.bg,
    fontWeight: '600',
    fontFamily: designFonts.sans,
  },
});
